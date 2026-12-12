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
	MAX_AUTHORIZED_KEY_INPUT,
	type PgPoolConnection,
	type PgPoolSource,
	type PostgresAuthorizedKeyTransaction,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

async function keys(tx: PostgresAuthorizedKeyTransaction) {
	return tx.resourceIds;
}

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
			 VALUES ($1, $2, $3, true, 1, '[]', '[]', '{}')`,
			[tenantId, context.actor.type, context.actor.id],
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

	async function grantPublicRead(tenantId: string) {
		const assignments = ACTOR_ASSIGNMENTS.map(({ scope, ...assignment }) => ({
			...assignment,
			scope: { ...scope, resource: { ...scope.resource, id: tenantId } },
		}));
		await pool.query(
			"UPDATE identity_projection SET assignments = $2, revision = revision + 1 WHERE tenant_id = $1",
			[tenantId, JSON.stringify(assignments)],
		);
	}

	// Change only the evidence returned to the adapter, leaving the database intact.
	function interceptRows(
		change: (fields: string, rows: Record<string, unknown>[]) => void,
	): PgPoolSource {
		return {
			async connect(): Promise<PgPoolConnection> {
				const client = await pool.connect();
				return {
					on: client.on.bind(client),
					removeListener: client.removeListener.bind(client),
					release: (error) => client.release(error),
					async query(sql, values) {
						const result = await client.query(sql, values);
						if (result.rows?.length)
							change(result.fields.map((field) => field.name).join(","), result.rows);
						return result;
					},
				};
			},
		};
	}

	async function addTeamRole(tenantId: string, role: "editor" | "blocked") {
		await pool.query(
			`UPDATE identity_projection SET groups = '[{"type":"team","id":"design"}]'::jsonb,
			 revision = revision + 1 WHERE tenant_id = $1`,
			[tenantId],
		);
		await pool.query(
			`INSERT INTO project_rolebook_member
				(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
			 VALUES ($1, 'p0001', 'team', 'design', $2, now(), 'user', 'owner')`,
			[tenantId, role],
		);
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
		await seedProjects(tenantId, 2, 2);
		await pool.query(
			`INSERT INTO project_rolebook_member
				(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
			 VALUES ($1, 'p0001', 'team', 'parent', 'editor', now(), 'user', 'owner'),
			        ($1, 'p0002', 'team', 'parent', 'editor', now(), 'user', 'owner')`,
			[tenantId],
		);
		// Only the parent team grants comment. Only p0001 also has a direct viewer row.
		const comment = { ...input, action: "comment", resourceIds: ["p0002", "p0001"] };
		expect(await reader.read(comment, keys)).toEqual(comment.resourceIds);
		expect(await reader.read({ ...comment, directMembershipOnly: true }, keys)).toEqual(["p0001"]);
		expect(
			await reader.read({ ...input, action: "comment", directMembershipOnly: true }, keys),
		).toEqual(["p0001"]);
		await pool.query(
			`UPDATE project_rolebook_member SET role = 'blocked'
			 WHERE tenant_id = $1 AND subject_type = 'team' AND subject_id = 'parent'`,
			[tenantId],
		);
		expect(await reader.read(input, projects)).toEqual([]);
		expect(await reader.read({ ...input, directMembershipOnly: true }, keys)).toEqual([]);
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
		expect(
			await reader.read({ ...input, directMembershipOnly: true, resourceIds: ["p0001"] }, keys),
		).toEqual([]);
	});

	test("a concurrent revocation and edit cannot mix old keys with new content", async () => {
		const { reader, input } = await fixture("snapshot");
		await pool.query(`INSERT INTO project (tenant_id, project_id, title)
			VALUES ('other', 'p0001', 'other tenant'), ('snapshot', 'p0002', 'private')`);
		expect(await reader.read({ ...input, resourceIds: ["p0002", "p0001"] }, keys)).toEqual([
			"p0001",
		]);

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
		await grantPublicRead(PROTOTYPE_TENANT);
		await seedProjects(PROTOTYPE_TENANT, 2, 2000);
		// public_reader makes every project a candidate. The first also has a direct grant.
		await pool.query(
			"UPDATE project SET is_public = true WHERE tenant_id = $1 AND project_id IN ('p0001', 'p2000')",
			[PROTOTYPE_TENANT],
		);
		const ids = await reader.read(input, keys);
		expect([...ids].sort()).toEqual(["p0001", "p2000"]);

		await seedProjects(PROTOTYPE_TENANT, 2001, 2001);
		let calls = 0;
		const read = reader.read(input, async () => {
			calls += 1;
		});
		await expect(read).rejects.toBeInstanceOf(AuthorizedKeyLimitError);
		await expect(read).rejects.toMatchObject({ code: "AUTHORIZED_KEY_LIMIT_EXCEEDED" });
		expect(calls).toBe(0);

		// Neither restriction should scan all 2,001 public_reader candidates.
		expect(await reader.read({ ...input, directMembershipOnly: true }, keys)).toEqual(["p0001"]);
		const resourceIds = ["p2000", "missing", "p0002", "p0001", "p2000"];
		expect(await reader.read({ ...input, resourceIds }, keys)).toEqual(["p2000", "p0001"]);
		for (const selection of [[], ["missing"], ["p0002"]]) {
			expect(await reader.read({ ...input, resourceIds: selection }, keys)).toEqual([]);
		}
	}, 15_000);

	test("direct membership requires a live row for the exact tenant, actor and project", async () => {
		const tenantId = "direct";
		const { reader, input } = await fixture(tenantId);
		await grantPublicRead(tenantId);
		await seedProjects(tenantId, 2, 7);
		await seedProjects("other-direct", 6, 6);
		await pool.query(
			"UPDATE project SET is_public = true WHERE tenant_id = $1 AND project_id <> 'p0002'",
			[tenantId],
		);
		await pool.query(
			"UPDATE project_rolebook_owner SET subject_id = 'alice' WHERE tenant_id = $1 AND resource_id = 'p0002'",
			[tenantId],
		);
		await pool.query(
			`INSERT INTO project_rolebook_member
				(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
			 VALUES ($1, 'p0003', 'user', 'alice', 'viewer', now() - interval '2 minutes', 'user', 'owner', now() - interval '1 minute'),
			        ($1, 'p0004', 'user', 'bob', 'viewer', now(), 'user', 'owner', NULL),
			        ($1, 'p0005', 'team', 'alice', 'viewer', now(), 'user', 'owner', NULL),
			        ('other-direct', 'p0006', 'user', 'alice', 'viewer', now(), 'user', 'owner', NULL),
			        ($1, 'p0007', 'user', 'alice', 'blocked', now(), 'user', 'owner', NULL)`,
			[tenantId],
		);
		const resourceIds = ["p0007", "p0006", "p0005", "p0004", "p0003", "p0002", "p0001"];
		expect(await reader.read({ ...input, resourceIds, directMembershipOnly: false }, keys)).toEqual(
			resourceIds.slice(1),
		);
		const direct = { ...input, directMembershipOnly: true };
		expect(await reader.read(direct, keys)).toEqual(["p0001"]);
		expect(await reader.read({ ...direct, resourceIds }, keys)).toEqual(["p0001"]);
		expect(await reader.read({ ...direct, resourceIds: [] }, keys)).toEqual([]);
	});

	test("only live direct rows consume the 2,000 slots, including denied rows", async () => {
		const tenantId = "direct-limit";
		const { reader, input } = await fixture(tenantId);
		await seedProjects(tenantId, 2, 2001);
		await pool.query(
			`INSERT INTO project_rolebook_member
				(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
			 SELECT tenant_id, project_id, 'user', 'alice',
			        CASE WHEN project_id = 'p2001' THEN 'viewer' ELSE 'blocked' END,
			        now() - interval '2 minutes', 'user', 'owner', CASE WHEN project_id = 'p0002' THEN now() - interval '1 minute' END
			 FROM project WHERE tenant_id = $1 AND project_id <> 'p0001'`,
			[tenantId],
		);
		const direct = { ...input, directMembershipOnly: true };
		expect([...(await reader.read(direct, keys))].sort()).toEqual(["p0001", "p2001"]);
		await pool.query(
			"UPDATE project_rolebook_member SET expires_at = NULL WHERE tenant_id = $1 AND resource_id = 'p0002'",
			[tenantId],
		);
		let called = false;
		const read = reader.read(direct, async () => {
			called = true;
		});
		await expect(read).rejects.toBeInstanceOf(AuthorizedKeyLimitError);
		await expect(read).rejects.toMatchObject({
			code: "AUTHORIZED_KEY_LIMIT_EXCEEDED",
			limit: 2000,
		});
		expect(called).toBe(false);
		const resourceIds = ["p2001", "missing", "p0002", "p0001", "p2001"];
		expect(await reader.read({ ...direct, resourceIds }, keys)).toEqual(["p2001", "p0001"]);
		const batch = Array.from(
			{ length: MAX_AUTHORIZED_KEY_INPUT },
			(_, index) => `p${String(index + 1).padStart(4, "0")}`,
		);
		expect(await reader.read({ ...input, resourceIds: batch }, keys)).toEqual(["p0001"]);
	}, 15_000);

	test("captures the selection before awaiting and detaches the callback handle", async () => {
		const { reader, input } = await fixture("selection");
		await seedProjects("selection", 2, 2);
		await grantPublicRead("selection");
		await pool.query("UPDATE project SET is_public = true WHERE tenant_id = 'selection'");
		const request = { ...input, resourceIds: ["p0002", "p0001"], directMembershipOnly: true };
		const read = reader.read(request, async (tx) => tx);
		request.resourceIds.pop();
		request.directMembershipOnly = false;
		const tx = await read;
		expect(tx.resourceIds).toEqual(["p0001"]);
		expect(Object.isFrozen(tx.resourceIds)).toBe(true);
		await expect(tx.query("SELECT 1")).rejects.toBeInstanceOf(DetachedPostgresTransactionError);
	});

	test("validates the 200 input slots before deduplication and rejects malformed filters", async () => {
		const { reader, input } = await fixture("invalid-selection");
		expect(MAX_AUTHORIZED_KEY_INPUT).toBe(200);
		const resourceIds = Array<string>(MAX_AUTHORIZED_KEY_INPUT).fill("p0001");
		expect(await reader.read({ ...input, resourceIds }, keys)).toEqual(["p0001"]);
		let called = false;
		const work = async () => {
			called = true;
		};
		for (const invalid of [[...resourceIds, "p0001"], ["p0001", ""], Array<string>(1), "p0001"]) {
			await expect(
				reader.read({ ...input, resourceIds: invalid as string[] }, work),
			).rejects.toThrow(RangeError);
		}
		await expect(
			reader.read({ ...input, directMembershipOnly: "true" as never }, work),
		).rejects.toThrow(TypeError);
		expect(called).toBe(false);
	});

	test("a missing owner on a selected project aborts the read", async () => {
		const { reader, input } = await fixture("corrupt-selection");
		await pool.query("DELETE FROM project_rolebook_owner WHERE tenant_id = 'corrupt-selection'");
		let called = false;
		for (const filter of [{ resourceIds: ["missing", "p0001"] }, { directMembershipOnly: true }]) {
			await expect(
				reader.read({ ...input, ...filter }, async () => {
					called = true;
				}),
			).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		}
		expect(called).toBe(false);
	});

	test("foreign candidate evidence aborts even when the local project would be allowed", async () => {
		const changed: string[] = [];
		const { reader, input } = await fixture(
			"foreign-candidate",
			interceptRows((fields, rows) => {
				// Leave the ID intact so ordinary hydration would find a valid local row.
				if (
					fields === "tenant_id,resource_id" ||
					fields === "tenant_id,subject_type,subject_id,resource_id"
				) {
					const column = fields.includes("subject_id") ? "subject_id" : "tenant_id";
					for (const row of rows) {
						row[column] = "foreign";
						changed.push(column);
					}
				}
			}),
		);
		let called = false;
		for (const directMembershipOnly of [false, true]) {
			await expect(
				reader.read({ ...input, directMembershipOnly, resourceIds: ["p0001"] }, async () => {
					called = true;
				}),
			).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		}
		expect(changed).toEqual(["tenant_id", "subject_id"]);
		expect(called).toBe(false);
	});

	test("a foreign hydrated team subject cannot silently remove a deny", async () => {
		const tenantId = "foreign-hydration";
		let corrupt = false;
		let changes = 0;
		const { reader, input } = await fixture(
			tenantId,
			interceptRows((_fields, rows) => {
				if (!corrupt) return;
				for (const row of rows) {
					if (row.subject_type === "team" && row.role === "blocked") {
						// Both values are known, but (team, alice) is not a requesting pair.
						row.subject_id = "alice";
						changes += 1;
					}
				}
			}),
		);
		await addTeamRole(tenantId, "blocked");
		const direct = { ...input, directMembershipOnly: true };
		expect(await reader.read(direct, keys)).toEqual([]);
		corrupt = true;
		let called = false;
		for (const selection of [direct, { ...input, resourceIds: ["p0001"] }]) {
			await expect(
				reader.read(selection, async () => {
					called = true;
				}),
			).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		}
		expect(changes).toBe(2);
		expect(called).toBe(false);
	});

	test("a disappearing lookahead cannot turn a partial scan into a complete result", async () => {
		const tenantId = "missing-lookahead";
		let batches = 0;
		const { reader, input } = await fixture(
			tenantId,
			interceptRows((fields, rows) => {
				if (
					(fields === "tenant_id,subject_type,subject_id,resource_id" ||
						fields === "resource_id") &&
					++batches === 2
				)
					rows.splice(0, 1);
			}),
		);
		await seedProjects(tenantId, 2, 201);
		await pool.query(
			`INSERT INTO project_rolebook_member
				(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
			 SELECT tenant_id, project_id, 'user', 'alice', 'viewer', now(), 'user', 'owner'
			 FROM project WHERE tenant_id = $1 AND project_id <> 'p0001'`,
			[tenantId],
		);
		let called = false;
		for (const directMembershipOnly of [true, false]) {
			batches = 0;
			await expect(
				reader.read({ ...input, directMembershipOnly }, async () => {
					called = true;
				}),
			).rejects.toMatchObject({ reason: "snapshot_unavailable" });
			expect(batches).toBe(2);
		}
		expect(called).toBe(false);
	});

	test.each([false, true])(
		"expiry during the query withholds the rows without retrying (directMembershipOnly %s)",
		async (directMembershipOnly) => {
			const tenantId = directMembershipOnly ? "direct-expiry" : "expiry";
			const { reader, input } = await fixture(tenantId);
			// Only the team grants comment. The direct viewer row must still be sealed.
			const request = { ...input, action: directMembershipOnly ? "comment" : "read" };
			if (directMembershipOnly) await addTeamRole(tenantId, "editor");
			await pool.query(
				`UPDATE project_rolebook_member
				 SET expires_at = clock_timestamp() + interval '500 milliseconds'
				 WHERE tenant_id = $1 AND subject_type = 'user'`,
				[tenantId],
			);
			let calls = 0;
			const read = reader.read({ ...request, directMembershipOnly }, async (tx) => {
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
			if (directMembershipOnly) {
				expect(await reader.read(request, keys)).toEqual(["p0001"]);
				expect(await reader.read({ ...request, directMembershipOnly }, keys)).toEqual([]);
			}
		},
	);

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
