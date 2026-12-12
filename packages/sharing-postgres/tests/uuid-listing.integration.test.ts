import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { trustedResource, type ResourceRef, type RoleAssignment } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createOwnerInventory,
	createSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantSharing,
} from "@rolebook/sharing";
import { Pool } from "pg";
import {
	accessPageIds,
	PROTOTYPE_ACTOR as actor,
	strictDefinition,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import {
	createPgExecutor,
	createPostgresAuthorizedKeyReader,
	createPostgresLocalIdentityProjection,
	createPostgresSharingAdapter,
	createPostgresSharingStack,
	createResourceSharingMigrations,
	type PgPoolConnection,
	type PostgresResourceDescriptor,
	type PostgresResourceSqlType,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const read = { type: "project", action: "read" } as const;
const primary = "aaaaaaaa-0000-4000-8000-000000000001";

// Adjacent allowed IDs cross 09/0a, the high bit, and finally just the last byte.
const overlap = "09000000-0000-4000-8000-000000000000";
const member = "0a000000-0000-4000-8000-000000000000";
const blocked = "10000000-0000-4000-8000-000000000000";
const aliasTarget = "2a000000-0000-4000-8000-000000000000";
const uppercase = aliasTarget.toUpperCase();
const publicOnly = "30000000-0000-4000-8000-000000000000";
const hint = "7f000000-0000-4000-8000-000000000000";
const owned = "80000000-0000-4000-8000-000000000009";
const last = "80000000-0000-4000-8000-00000000000a";

function numbered(n: number) {
	return `ff000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function viewer(id: string): RoleAssignment {
	return {
		subject: actor,
		role: "project_viewer",
		scope: { resource: { type: "project", id }, appliesTo: "self" },
	};
}

function publicReader(tenantId: string, subject: ResourceRef = actor): RoleAssignment {
	return {
		subject,
		role: "public_reader",
		scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "descendants" },
	};
}

function continuation(page: { exhausted: boolean; nextCursor?: string }) {
	expect(page.exhausted).toBe(false);
	if (!page.nextCursor) throw new Error("Missing continuation");
	return page.nextCursor;
}

// On these small fixtures the scan cannot hit its candidate cap. Each page must
// fill or exhaust, including when a caller changes the limit between requests.
async function traverse<T>(
	list: (input: {
		type: "project";
		limit: number;
		cursor?: string;
	}) => Promise<{ resources: readonly T[]; exhausted: boolean; nextCursor?: string }>,
	limits: number[],
	maxRows: number,
) {
	const rows: T[] = [];
	let cursor: string | undefined;
	for (let i = 0; i <= maxRows; i++) {
		const limit = limits[i % limits.length] ?? 1;
		const page = await list({ type: "project", limit, ...(cursor && { cursor }) });
		rows.push(...page.resources);
		if (page.exhausted) {
			expect(page.nextCursor).toBeUndefined();
			expect(page.resources.length).toBeLessThanOrEqual(limit);
			return rows;
		}
		expect(page.resources).toHaveLength(limit);
		cursor = continuation(page);
	}
	throw new Error("Listing did not exhaust");
}

async function decisions(tenant: TenantSharing<SharingResourceConfigurations>, ids: string[]) {
	const expected = [];
	for (const id of ids) {
		const allowed = { read: false, comment: false, manage: false };
		for (const action of ["read", "comment", "manage"] as const) {
			allowed[action] = (
				await tenant.authorize({ resource: { type: "project", id }, action })
			).allowed;
		}
		if (Object.values(allowed).some(Boolean)) expected.push({ id, allowed });
	}
	return expected;
}

type Statement = { sql: string; values: unknown[] };
interface Plan {
	"Node Type": string;
	"Index Name"?: string;
	"Index Cond"?: string;
	"Actual Rows": number;
	Plans?: Plan[];
}

function nodes(plan: Plan): Plan[] {
	return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

// Replay the actual bound candidate queries outside the strict page's deadline.
async function explain(pool: Pool, statement: Statement) {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		// Prove the native index can serve the lookup, independent of small-table scan costs.
		await client.query("SET LOCAL enable_seqscan = off");
		await client.query("SET LOCAL enable_bitmapscan = off");
		await client.query("SET LOCAL enable_hashjoin = off");
		await client.query("SET LOCAL enable_mergejoin = off");
		const result = await client.query<{ "QUERY PLAN": [{ Plan: Plan }] }>(
			`EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF, TIMING OFF, SUMMARY OFF) ${statement.sql}`,
			statement.values,
		);
		const plan = result.rows[0]?.["QUERY PLAN"][0].Plan;
		if (!plan) throw new Error("Missing candidate plan");
		return nodes(plan);
	} finally {
		try {
			await client.query("ROLLBACK");
		} finally {
			client.release();
		}
	}
}

function listingCases(
	tenantSqlType: PostgresResourceSqlType,
	resourceSqlType: PostgresResourceSqlType,
) {
	const schema = `listing_${crypto.randomUUID().replaceAll("-", "")}`;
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
		idColumn: "id",
		tenantSqlType,
		resourceSqlType,
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) =>
			trustedResource(
				{ type: "project", id: String(row.id) },
				[{ type: "workspace", id: String(row.tenant_id) }],
				{ public: row.is_public === true },
			),
	};
	const other =
		tenantSqlType === "text" ? primary.toUpperCase() : "bbbbbbbb-0000-4000-8000-000000000002";
	const large = tenantSqlType === "text" ? "large" : "cccccccc-0000-4000-8000-000000000003";
	const textIds = resourceSqlType === "text" ? [uppercase, "2b-not-a-uuid"] : [];
	const ids = [overlap, member, blocked, aliasTarget, ...textIds, publicOnly, hint, owned, last];
	const narrow = { type: "user", id: "narrow" };
	const broad = { type: "user", id: "broad" };

	async function identity(
		tenantId: string,
		assignments: RoleAssignment[],
		subject: ResourceRef = actor,
	) {
		await pool.query(
			`INSERT INTO identity_projection
			(tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes)
			VALUES ($1, $2, $3, true, 1, $4, '[]', '{}')`,
			[tenantId, subject.type, subject.id, JSON.stringify(assignments)],
		);
	}

	async function projects(tenantId: string, keys: string[], visible: string[], owners: string[]) {
		await pool.query(
			`WITH inserted AS (
			INSERT INTO project (tenant_id, id, is_public)
			SELECT $1, id, id = ANY($3::${resourceSqlType}[]) FROM unnest($2::${resourceSqlType}[]) AS p(id)
			RETURNING tenant_id, id
		)
		INSERT INTO project_rolebook_owner
			(tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
		SELECT tenant_id, id, 'user', CASE WHEN id = ANY($4::${resourceSqlType}[]) THEN $5 ELSE 'owner' END,
			now(), 'user', 'owner' FROM inserted`,
			[tenantId, keys, visible, owners, actor.id],
		);
	}

	async function memberships(
		tenantId: string,
		grants: [string, string][],
		subject: ResourceRef = actor,
	) {
		await pool.query(
			`INSERT INTO project_rolebook_member
				(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
			SELECT $1, id, $2, $3, role, now(), 'user', 'owner'
			FROM unnest($4::${resourceSqlType}[], $5::text[]) AS grants(id, role)`,
			[
				tenantId,
				subject.type,
				subject.id,
				grants.map(([id]) => id),
				grants.map(([, role]) => role),
			],
		);
	}

	beforeAll(async () => {
		await pool.query(`CREATE SCHEMA ${schema}`);
		await pool.query(`CREATE TABLE project (
			tenant_id ${tenantSqlType} NOT NULL, id ${resourceSqlType} NOT NULL,
			version text NOT NULL DEFAULT '1', is_public boolean NOT NULL,
			PRIMARY KEY (tenant_id, id))`);
		await pool.query(`CREATE TABLE identity_projection (
			tenant_id ${tenantSqlType} NOT NULL, subject_type text NOT NULL, id text NOT NULL,
			eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL,
			groups jsonb NOT NULL, attributes jsonb NOT NULL, expires_at timestamptz,
			PRIMARY KEY (tenant_id, subject_type, id))`);
		for (const migration of createResourceSharingMigrations(resource))
			await pool.query(migration.sql);

		// A hint can select a physical UUID through an alias, but the assignment must still
		// match the exact canonical ID. On text, the uppercase spelling is a separate project.
		await identity(
			primary,
			[
				overlap,
				blocked,
				uppercase,
				hint,
				`{${hint}}`,
				hint.replaceAll("-", ""),
				"2b-not-a-uuid",
			].map(viewer),
		);
		await identity(other, [publicReader(other)]);
		await projects(primary, ids.toReversed(), [publicOnly], [overlap, owned]);
		await projects(other, ids, [member, blocked, publicOnly, owned, last], []);
		await memberships(primary, [
			[overlap, "viewer"],
			[member, "editor"],
			[blocked, "blocked"],
			[last, "viewer"],
		]);
		await memberships(other, [
			[blocked, "blocked"],
			[aliasTarget, "editor"],
		]);

		await projects(
			large,
			Array.from({ length: 2002 }, (_, i) => numbered(i + 1)),
			[numbered(2002)],
			[],
		);
		await identity(large, [publicReader(large)]);
		await identity(large, [], narrow);
		await identity(large, [publicReader(large, broad)], broad);
		// Give the planner real selectivity. Neither principal is the denied reader.
		await pool.query(
			`INSERT INTO project_rolebook_member
			(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
			SELECT tenant_id, id, 'user', id::text, 'viewer', now(), 'user', 'owner'
			FROM project WHERE tenant_id = $1`,
			[large],
		);
		for (const subject of [narrow, broad])
			await memberships(
				large,
				[
					[numbered(1), "viewer"],
					[numbered(2), "viewer"],
				],
				subject,
			);
		await pool.query(
			"ANALYZE project; ANALYZE project_rolebook_owner; ANALYZE project_rolebook_member",
		);
	}, 60_000);

	afterAll(async () => {
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 30_000);

	function fixture(inspect?: (rows: Record<string, unknown>[]) => void) {
		const candidates: Statement[] = [];
		const identityReads: string[] = [];
		const executor = createPgExecutor({
			async connect(): Promise<PgPoolConnection> {
				const client = await pool.connect();
				return {
					on: client.on.bind(client),
					removeListener: client.removeListener.bind(client),
					release: (error) => client.release(error),
					async query(sql, values = []) {
						if (/\bAS (candidate|hinted)\b/.test(sql)) candidates.push({ sql, values });
						if (sql.includes("identity_projection")) identityReads.push(sql);
						const result = await client.query(sql, values);
						inspect?.(result.rows);
						return result;
					},
				};
			},
		});
		const projection = { table: [schema, "identity_projection"] };
		const local = createPostgresLocalIdentityProjection(projection);
		const source: TenantIdentityAdapter = {
			async resolvePrincipal(input) {
				return (await local.identity.resolvePrincipalInTransaction({ executor, ...input }))
					.principal;
			},
			async matchesInvitationRecipient() {
				return false;
			},
		};
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: local.lockEligibleSubjects,
			pageIdentity: { source, resolver: local.identity },
		});
		const definition = strictDefinition(adapter);
		const listingCursorKey = generateListingCursorKey();
		const sharing = createSharing({
			definition,
			identity: source,
			listingCursorKey,
			requireCapabilities: ["listing"],
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		});
		const reader = createPostgresAuthorizedKeyReader({ sharing, adapter });
		const tenant = (tenantId: string, subject: ResourceRef = actor) =>
			sharing.forTenant({ tenantId, actor: subject });
		return {
			tenant,
			reader,
			candidates,
			identityReads,
			adapter,
			stack: {
				definition,
				listingCursorKey,
				storage: { executor },
				descriptors: { project: resource },
				identity: { source, projection },
				requireCapabilities: ["listing"] as const,
			},
		};
	}

	test("owner inventory returns exact native keys and refuses inconsistent evidence", async () => {
		const { stack, identityReads } = fixture();
		const inventory = createOwnerInventory({ resources: stack.definition.resources });
		const input = { type: "project", tenantId: primary, owner: actor, limit: 1 } as const;
		const first = await inventory.list(input);
		expect(first.items.map((item) => item.resource.id)).toEqual([overlap]);
		const second = await inventory.list({ ...input, cursor: continuation(first) });
		expect(second.items.map((item) => item.resource.id)).toEqual([owned]);
		expect(second.exhausted).toBe(true);
		expect((await inventory.list({ ...input, tenantId: other })).items).toEqual([]);
		expect(identityReads).toEqual([]);
		for (const setting of ["encoding", "client_encoding"]) {
			const unsupported = fixture((rows) => {
				for (const row of rows) if ("client_encoding" in row) row[setting] = "LATIN1";
			});
			await expect(
				createOwnerInventory({ resources: unsupported.stack.definition.resources }).list({
					...input,
					tenantId: other,
				}),
			).rejects.toMatchObject({ code: "OWNER_INVENTORY_UNAVAILABLE", reason: "invalid_page" });
		}
		if (tenantSqlType === "uuid")
			await expect(inventory.list({ ...input, tenantId: primary.toUpperCase() })).rejects.toThrow();
		if (resourceSqlType === "uuid") {
			const alias = fixture((rows) => {
				for (const row of rows) if (row.resource_id === owned) row.resource_id = `{${owned}}`;
			});
			await expect(
				createOwnerInventory({ resources: alias.stack.definition.resources }).list(input),
			).rejects.toMatchObject({ reason: "invalid_page" });
		}
		const broken = fixture((rows) => {
			for (const row of rows) if (row.resource_id === owned) row.sharing_revision = null;
		});
		await expect(
			createOwnerInventory({ resources: broken.stack.definition.resources }).list(input),
		).rejects.toMatchObject({ code: "OWNER_INVENTORY_UNAVAILABLE", reason: "invalid_page" });
	});

	test("the checked stack can require listing and serve a page", async () => {
		const { sharing } = await createPostgresSharingStack(fixture().stack);
		const page = await sharing
			.forTenant({ tenantId: primary, actor })
			.listAccessible({ ...read, limit: 1 });
		expect(accessPageIds(page)).toEqual([overlap]);
	});

	for (const [plan, tenantId, allowedIds] of [
		["narrow", primary, [overlap, member, ...textIds, hint, owned, last]],
		["tenant-wide", other, [member, aliasTarget, publicOnly, owned, last]],
	] as const) {
		test(`${plan} pages and authorized keys agree with individual decisions across shared IDs`, async () => {
			const { tenant, reader } = fixture();
			const bound = tenant(tenantId);
			const expected = await decisions(bound, ids);
			const readable = expected.filter((entry) => entry.allowed.read).map((entry) => entry.id);
			expect(readable).toEqual([...allowedIds]);
			for (const limits of [[1], [2], [1, 2, 1]]) {
				const accessible = await traverse(
					(input) => bound.listAccessible({ ...input, action: "read" }),
					limits,
					ids.length,
				);
				expect(accessible.map((item) => item.resource.id)).toEqual(readable);
				for (const item of accessible)
					expect(item.snapshot.ancestors).toEqual([{ type: "workspace", id: tenantId }]);
				const access = await traverse((input) => bound.listAccess(input), limits, ids.length);
				expect(access.map(({ resource, allowed }) => ({ id: resource.id, allowed }))).toEqual(
					expected,
				);
			}
			const rows = await reader.read({ ...read, context: { tenantId, actor } }, async (tx) => {
				expect(tx.context.tenantId).toBe(tenantId);
				expect(tx.resourceIds).toEqual(readable);
				return (
					await tx.query(
						`SELECT tenant_id, id FROM project
					WHERE tenant_id = $1 AND id = ANY($2::${resourceSqlType}[]) ORDER BY id`,
						[tx.context.tenantId, tx.resourceIds],
					)
				).rows;
			});
			expect(rows).toEqual(readable.map((id) => ({ tenant_id: tenantId, id })));
		}, 30_000);
	}

	test("direct memberships and selected IDs are exact, tenant-scoped and in the requested order", async () => {
		const { reader } = fixture();
		const input = { ...read, context: { tenantId: primary, actor } };
		const selected = [last, hint, member, last, numbered(1), blocked, owned, overlap];
		const direct = { ...input, directMembershipOnly: true };
		expect(await reader.read(direct, async (tx) => tx.resourceIds)).toEqual([
			overlap,
			member,
			last,
		]);
		expect(
			await reader.read({ ...direct, resourceIds: selected }, async (tx) => tx.resourceIds),
		).toEqual([last, member, overlap]);
		expect(
			await reader.read({ ...input, resourceIds: selected }, async (tx) => tx.resourceIds),
		).toEqual([last, hint, member, owned, overlap]);
		// The alias of a live membership must never select the canonical UUID. A
		// text descriptor can address the independent, case-sensitive text row.
		const aliases = [
			member.toUpperCase(),
			`{${member}}`,
			member.replaceAll("-", ""),
			uppercase,
			"2b-not-a-uuid",
		];
		expect(
			await reader.read({ ...input, resourceIds: aliases }, async (tx) => tx.resourceIds),
		).toEqual(textIds);
		expect(
			await reader.read({ ...direct, resourceIds: aliases }, async (tx) => tx.resourceIds),
		).toEqual([]);
	});

	test("hint lookahead resumes after the last returned key, preserving UUID aliases only on UUID columns", async () => {
		const { adapter } = fixture();
		const request = {
			tenantId: primary,
			principals: [narrow],
			includeAllTenantResources: false,
			resourceIds: [uppercase, hint, `{${hint}}`, hint.replaceAll("-", "")],
			limit: 1,
		};
		const first = await adapter.listCandidates(request);
		const firstId = resourceSqlType === "text" ? uppercase : aliasTarget;
		expect(first.candidates).toEqual([{ resourceId: firstId, cursor: firstId }]);
		const cursor = continuation(first);
		expect(cursor).toBe(firstId);
		const next = await adapter.listCandidates({ ...request, cursor });
		expect(next).toEqual({ candidates: [{ resourceId: hint, cursor: hint }], exhausted: true });
	});

	test("sealed positions reject another tenant, actor, action or listing kind", async () => {
		const { tenant } = fixture();
		const bound = tenant(primary);
		const input = { type: "project", limit: 1 } as const;
		const cursor = continuation(await bound.listAccessible({ ...input, action: "read" }));
		const access = continuation(await bound.listAccess(input));
		for (const foreign of [tenant(other), tenant(primary, narrow)]) {
			await expect(
				foreign.listAccessible({ ...input, action: "read", cursor }),
			).rejects.toMatchObject({ code: "INVALID_CURSOR" });
			await expect(foreign.listAccess({ ...input, cursor: access })).rejects.toMatchObject({
				code: "INVALID_CURSOR",
			});
		}
		await expect(
			bound.listAccessible({ ...input, action: "comment", cursor }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		await expect(bound.listAccess({ ...input, cursor })).rejects.toMatchObject({
			code: "INVALID_CURSOR",
		});
		await expect(
			bound.listAccessible({ ...input, action: "read", cursor: access }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
	});

	test("2,001 consecutive denials leave a resumable empty page and refuse partial authorized keys", async () => {
		const { tenant, reader, candidates } = fixture();
		const bound = tenant(large);
		for (const method of ["listAccessible", "listAccess"] as const) {
			const page = (cursor?: string) => {
				const input = { type: "project", limit: 1, ...(cursor && { cursor }) } as const;
				return method === "listAccess"
					? bound.listAccess(input)
					: bound.listAccessible({ ...input, action: "read" });
			};
			const first = await page();
			expect(first.resources).toEqual([]);
			candidates.length = 0;
			const next = await page(continuation(first));
			expect(candidates[0]?.values[1]).toBe(numbered(2000));
			expect(accessPageIds(next)).toEqual([numbered(2002)]);
			expect(next.exhausted).toBe(true);
			expect(next.nextCursor).toBeUndefined();
		}
		let called = false;
		await expect(
			reader.read({ ...read, context: { tenantId: large, actor } }, async () => {
				called = true;
			}),
		).rejects.toMatchObject({ code: "AUTHORIZED_KEY_LIMIT_EXCEEDED" });
		expect(called).toBe(false);
	}, 30_000);

	for (const subject of [narrow, broad]) {
		test(`${subject.id} candidate lookup uses native index conditions before and after the cursor`, async () => {
			const { tenant, candidates } = fixture();
			const bound = tenant(large, subject);
			const first = await bound.listAccessible({ ...read, limit: 1 });
			const second = await bound.listAccessible({ ...read, limit: 1, cursor: continuation(first) });
			expect(accessPageIds(first)).toEqual([numbered(1)]);
			expect(accessPageIds(second)).toEqual([numbered(2)]);
			expect(candidates.map((query) => query.values[1])).toEqual([null, numbered(1)]);
			for (const [i, statement] of candidates.entries()) {
				const plan = await explain(pool, statement);
				const index = subject === narrow ? "project_rolebook_member_subject_idx" : "project_pkey";
				const scan = plan.find((node) => node["Index Name"] === index);
				expect(scan?.["Actual Rows"]).toBeGreaterThan(0);
				const condition = scan?.["Index Cond"] ?? "";
				expect(condition).toContain("tenant_id =");
				if (subject === narrow) {
					expect(condition).toContain("subject_type =");
					expect(condition).toContain("subject_id =");
				} else expect(plan.map((node) => node["Node Type"])).not.toContain("Sort");
				if (i === 1) expect(condition).toContain(subject === narrow ? "resource_id >" : "id >");
			}
		});
	}

	return fixture;
}

suite("PostgreSQL listing with text tenants", () => {
	for (const key of ["text", "uuid"] as const)
		describe(`${key} resources`, () => {
			listingCases("text", key);
		});
});

suite("PostgreSQL listing with UUID tenants", () => {
	for (const key of ["text", "uuid"] as const)
		describe(`${key} resources`, () => {
			const fixture = listingCases("uuid", key);
			for (const marker of ["assignments", "is_public", "incarnation_id", "role"]) {
				test(`noncanonical UUID tenant in ${marker} evidence fails the entire page`, async () => {
					let changed = false;
					const { tenant } = fixture((rows) => {
						const row = rows.find(
							(item) => item.tenant_id === primary && Object.hasOwn(item, marker),
						);
						if (row) {
							row.tenant_id = primary.toUpperCase();
							changed = true;
						}
					});
					await expect(
						tenant(primary).listAccessible({ ...read, limit: 10 }),
					).rejects.toMatchObject({
						code: "ACCESS_LISTING_UNAVAILABLE",
						reason: marker === "assignments" ? "identity_evidence_missing" : "snapshot_unavailable",
					});
					expect(changed).toBe(true);
				});
			}
			test("noncanonical UUID tenants cannot list or invoke application SQL", async () => {
				const { tenant, reader, candidates, identityReads } = fixture();
				for (const tenantId of [
					primary.toUpperCase(),
					`{${primary}}`,
					primary.replaceAll("-", ""),
					"malformed-uuid",
				]) {
					const bound = tenant(tenantId);
					const refusal = {
						code: "HIERARCHY_UNAVAILABLE",
						reason: "profile_mismatch",
					};
					await expect(bound.listAccessible({ ...read, limit: 1 })).rejects.toMatchObject(refusal);
					await expect(bound.listAccess({ type: "project", limit: 1 })).rejects.toMatchObject(
						refusal,
					);
					let called = false;
					await expect(
						reader.read({ ...read, context: { tenantId, actor } }, async () => {
							called = true;
						}),
					).rejects.toMatchObject(refusal);
					expect(called).toBe(false);
				}
				expect(candidates).toHaveLength(0);
				expect(identityReads).toHaveLength(0);
			});
		});
});
