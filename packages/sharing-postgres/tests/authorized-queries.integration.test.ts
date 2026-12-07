/**
 * Named authorized queries against a real PostgreSQL server. Every page here runs the production
 * driver: the checked executor's read-page lease, the SERIALIZABLE READ ONLY transaction, the
 * keyset SQL, strict hydration and the shared engine's canonical checks.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	captureResolvedPrincipal,
	evaluateLoadedAccess,
	getVersionedTransactionRuntime,
	requestingPrincipals,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool, type PoolClient } from "pg";
import { getPostgresAdapterAuthority } from "../src/adapter.js";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresAuthorizedQueries,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type PgPoolConnection,
	type PostgresSharingAdapter,
	QueryCloseError,
	QueryConfigurationError,
	type QueryDefinition,
	type QueryResult,
} from "../src/index.js";
import { getPostgresPolicyAuthority } from "../src/policy-store.js";
import { readAuthorizationAccessInTransaction } from "../src/reads.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const CURSOR_KEY = generateListingCursorKey();
const TENANT = "t1";
const alice = Object.freeze({ type: "user", id: "alice" });
const bob = Object.freeze({ type: "user", id: "bob" });
const carol = Object.freeze({ type: "user", id: "carol" });
const owner = Object.freeze({ type: "user", id: "owner" });
const design = Object.freeze({ type: "team", id: "design" });

type Page = Extract<QueryResult, { ok: true }>["page"];
const page = (result: QueryResult): Page => {
	if (!result.ok) throw new Error(`expected a page, got ${result.code}`);
	return result.page;
};

const policy = definePolicy({
	version: "1",
	resources: {
		workspace: { actions: ["read"] },
		document: { parent: "workspace", actions: ["read", "update", "share"] },
	},
	roles: {
		owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
		viewer: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		blocked: { scope: "document", rules: [{ effect: "deny", permission: "document:read" }] },
		ws_reader: {
			scope: "workspace",
			rules: [
				{
					effect: "allow",
					permission: "document:read",
					where: { fact: "resource.status", operator: "equals", value: "public" },
				},
			],
		},
		regional: {
			scope: "workspace",
			rules: [
				{
					effect: "allow",
					permission: "document:read",
					where: { fact: "context.region", operator: "equals", value: "eu" },
				},
			],
		},
	},
} as never);

const filters = {
	rank: {
		column: "rank",
		type: "integer",
		operators: ["eq", "in", "gt", "gte", "lt", "lte", "isNull"],
		disclosable: true,
	},
	big: {
		column: "big",
		type: "integer",
		operators: ["eq", "gt", "lt", "isNull"],
		disclosable: true,
	},
	small: { column: "small", type: "integer", operators: ["eq", "in"], disclosable: true },
	title: {
		column: "title",
		type: "string",
		operators: ["eq", "in", "gt", "gte", "lt", "lte", "isNull"],
		disclosable: true,
	},
	status: {
		column: "status",
		type: "string",
		operators: ["eq", "in", "isNull"],
		disclosable: true,
	},
	archived: {
		column: "archived",
		type: "boolean",
		operators: ["eq", "in", "isNull"],
		disclosable: true,
	},
} as const;

function query(
	name: string,
	sort: Partial<QueryDefinition["sort"]> = {},
	extra: Partial<QueryDefinition> = {},
): QueryDefinition {
	return {
		name,
		version: "v1",
		resourceType: "document",
		action: "read",
		schemaVersion: "s1",
		table: "document",
		tenantColumn: "tenant_id",
		idColumn: "id",
		filters,
		sort: {
			column: "rank",
			type: "integer",
			direction: "asc",
			nulls: "first",
			disclosable: true,
			...sort,
		},
		...extra,
	};
}

const QUERIES: readonly QueryDefinition[] = [
	query("byRank"),
	query("byRankDescLast", { direction: "desc", nulls: "last" }),
	query("byRankAscLast", { nulls: "last" }),
	query("byRankDescFirst", { direction: "desc" }),
	query("byTitle", { column: "title", type: "string" }),
	query("byTitleDesc", { column: "title", type: "string", direction: "desc", nulls: "last" }),
	query("byBig", { column: "big", type: "integer" }),
	query("byArchived", { column: "archived", type: "boolean" }),
];

interface Doc {
	id: string;
	rank: number | null;
	big: string | null;
	small: number | null;
	title: string | null;
	status: string | null;
	archived: boolean | null;
}

const TITLES = ["alpha", "Alpha", "beta", "été", "zeta", "\u{1F600}", "～", "a'b", "", "Z"];
const ID_SHAPES = ["doc", "Doc", "dé", "d\u{1F600}", "D-"];
function generated(): Doc[] {
	const docs: Doc[] = [];
	for (let index = 0; index < 260; index++) {
		docs.push({
			id: `${ID_SHAPES[index % ID_SHAPES.length]}-${(index * 7919) % 1009}`,
			rank: index % 9 === 0 ? null : (index * 31) % 23,
			big: index % 10 === 0 ? null : String(9_007_199_254_740_991 - ((index * 13) % 40)),
			small: index % 8 === 0 ? null : (index % 5) - 2,
			title: index % 12 === 0 ? null : (TITLES[index % TITLES.length] as string),
			status: index % 6 === 0 ? null : index % 3 === 0 ? "public" : "private",
			archived: index % 7 === 0 ? null : index % 2 === 0,
		});
	}
	return docs;
}

/** Independent reference total order: null rank, value (UTF-8 bytes for strings), ID bytes. */
function referenceOrder(sort: QueryDefinition["sort"], key: (doc: Doc) => unknown) {
	return (a: Doc, b: Doc): number => {
		const av = key(a);
		const bv = key(b);
		if ((av === null) !== (bv === null))
			return (av === null ? -1 : 1) * (sort.nulls === "first" ? 1 : -1);
		if (av !== null) {
			let order: number;
			if (sort.type === "string")
				order = Buffer.compare(
					Buffer.from(av as string, "utf8"),
					Buffer.from(bv as string, "utf8"),
				);
			else if (sort.type === "boolean") order = Number(av) - Number(bv);
			else order = Number(BigInt(av as number | string) - BigInt(bv as number | string));
			if (order !== 0) return Math.sign(order) * (sort.direction === "asc" ? 1 : -1);
		}
		return Buffer.compare(Buffer.from(a.id, "utf8"), Buffer.from(b.id, "utf8"));
	};
}

interface Recorder {
	statements: { connection: number; sql: string }[];
	released: { connection: number; discard: boolean }[];
	connects: number;
	gate?: Promise<void>;
	fail?: (sql: string) => Error | undefined;
	afterQuery?: (sql: string) => Promise<void>;
}

function recordingSource(pool: Pool, recorder: Recorder) {
	return {
		async connect(): Promise<PgPoolConnection> {
			recorder.connects += 1;
			const connection = recorder.connects;
			if (recorder.gate) await recorder.gate;
			const client: PoolClient = await pool.connect();
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(sql, values) {
					recorder.statements.push({ connection, sql });
					const injected = recorder.fail?.(sql);
					if (injected) throw injected;
					const result = await client.query(sql, values ? [...values] : undefined);
					await recorder.afterQuery?.(sql);
					return result;
				},
				release(error) {
					recorder.released.push({ connection, discard: error === true });
					client.release(error);
				},
			};
		},
	};
}

/** Poll a condition with a generous bound; never a timing assertion. */
async function waitFor(condition: () => boolean, maxMs = 10_000): Promise<void> {
	const started = performance.now();
	while (!condition()) {
		if (performance.now() - started > maxMs) throw new Error("condition not reached");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

suite("named authorized queries on PostgreSQL", () => {
	const schema = `named_query_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 12,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	const recorder: Recorder = { statements: [], released: [], connects: 0 };
	const executor = createPgExecutor(recordingSource(pool, recorder));
	const descriptor = {
		resourceType: "document",
		table: "document",
		// Unqualified table: the hierarchy control profile must be explicit (never search_path).
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [{ type: "workspace", id: "ws" }], {
				status: (row.status ?? null) as string | null,
			}),
	};
	const fencePolicy = createPostgresPolicyFence({ schema });
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const store = createPostgresPolicyStore({ executor, schema });
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const docs = generated();
	let sharing: VersionedResourceSharing<SharingResourceConfigurations>;

	/** Pages never use this adapter; the default refuses so a page that did would fail. */
	const refusingIdentity = {
		async resolvePrincipal(): Promise<never> {
			throw new Error("external identity must not be used");
		},
		async matchesInvitationRecipient(): Promise<never> {
			throw new Error("external identity must not be used");
		},
	};
	async function versionedSharing(
		over: PostgresSharingAdapter,
		policyStore = store,
		identity: TenantIdentityAdapter = refusingIdentity,
	): Promise<VersionedResourceSharing<SharingResourceConfigurations>> {
		return (await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					document: {
						adapter: over,
						ownershipRole: "owner",
						memberRoles: { viewer: "viewer", blocked: "blocked" },
						actions: { read: "document:read", update: "document:update" },
						management: {
							members: "document:share",
							invitations: "document:share",
							ownership: "document:share",
						},
					},
				},
			}),
			policyStore,
			identity,
			invitationTokens: createHmacInvitationTokens(CURSOR_KEY),
		})) as unknown as VersionedResourceSharing<SharingResourceConfigurations>;
	}

	const factory = (overrides: Record<string, unknown> = {}) =>
		createPostgresAuthorizedQueries({
			adapter,
			sharing,
			identity: projection.identity,
			queries: QUERIES,
			listingCursorKey: CURSOR_KEY,
			environmentId: "pg-test",
			...overrides,
		} as never);

	async function insertDoc(tenant: string, doc: Doc, initialize = true) {
		await executor.query(
			"INSERT INTO document (tenant_id, id, version, rank, big, small, title, status, archived) VALUES ($1, $2, '1', $3, $4, $5, $6, $7, $8)",
			[tenant, doc.id, doc.rank, doc.big, doc.small, doc.title, doc.status, doc.archived],
		);
		if (initialize)
			await executor.query(
				"INSERT INTO document_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES ($1, $2, $3, $4, now(), 'user', 'owner')",
				[
					tenant,
					doc.id,
					doc.id.endsWith("7") ? "user" : owner.type,
					doc.id.endsWith("7") ? "alice" : owner.id,
				],
			);
	}
	async function member(
		tenant: string,
		id: string,
		subject: { type: string; id: string },
		role: string,
		expires: string | null = null,
	) {
		await executor.query(
			`INSERT INTO document_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ($1, $2, $3, $4, $5, now(), 'user', 'owner', ${expires ?? "NULL"})`,
			[tenant, id, subject.type, subject.id, role],
		);
	}

	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(
			`CREATE TABLE document (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL,
			rank integer, big bigint, small smallint, title text, status varchar(20), archived boolean,
			code text, legacy char(4), PRIMARY KEY (tenant_id, id))`,
		);
		await executor.query(
			`CREATE INDEX document_query_rank ON document (tenant_id COLLATE "C", rank ASC NULLS FIRST, id COLLATE "C")`,
		);
		await executor.query(
			"CREATE TABLE identity_projection (tenant_id text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL, expires_at timestamptz, subject_type text NOT NULL DEFAULT 'user', groups jsonb NOT NULL DEFAULT '[]', attributes jsonb NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, subject_type, id))",
		);
		for (const migration of createResourceSharingMigrations(descriptor))
			await executor.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		const wsReader = JSON.stringify([
			{
				subject: alice,
				role: "ws_reader",
				scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
			},
		]);
		const regional = JSON.stringify([
			{
				subject: bob,
				role: "regional",
				scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
			},
		]);
		for (const tenant of [TENANT, "t2", "t3"]) {
			await executor.query(
				"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments, groups) VALUES ($1, 'alice', true, 1, $2, $3)",
				[tenant, wsReader, JSON.stringify([design])],
			);
			await executor.query(
				"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments) VALUES ($1, 'bob', true, 1, $2)",
				[tenant, regional],
			);
			await executor.query(
				"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments, expires_at) VALUES ($1, 'carol', true, 1, '[]', now() - interval '1 second')",
				[tenant],
			);
		}
		for (const [index, doc] of docs.entries()) {
			await insertDoc(TENANT, doc);
			// One membership row per subject and resource: direct grants, denies and expiries.
			if (index % 11 === 0) await member(TENANT, doc.id, alice, "blocked");
			else if (index % 13 === 0)
				await member(TENANT, doc.id, alice, "viewer", "now() - interval '1 hour'");
			else if (index % 17 === 0)
				await member(TENANT, doc.id, alice, "viewer", "now() + interval '1 hour'");
			else if (index % 5 === 0) await member(TENANT, doc.id, alice, "viewer");
			// The same through the actor's team, including a team deny and an expired team deny.
			if (index % 19 === 0)
				await member(TENANT, doc.id, design, "blocked", "now() - interval '1 hour'");
			else if (index % 23 === 0) await member(TENANT, doc.id, design, "blocked");
			else if (index % 7 === 0) await member(TENANT, doc.id, design, "viewer");
			// The same rows exist in another tenant with every grant, so a leak would show.
			if (index < 40) {
				await insertDoc("t2", doc);
				await member("t2", doc.id, alice, "viewer");
			}
		}
		sharing = await versionedSharing(adapter);
	}, 180_000);

	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120_000);

	/** The canonical check per resource through the protected-write loader, one snapshot. */
	async function oracle(subject: typeof alice, tenant = TENANT): Promise<Set<string>> {
		const bridge = getVersionedTransactionRuntime(sharing);
		const authority = getPostgresPolicyAuthority(store);
		const context = getPostgresAdapterAuthority(adapter);
		return executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			const clock = await tx.query("SELECT transaction_timestamp() AS at");
			const evaluatedAt = (clock.rows[0] as { at: Date }).at.toISOString();
			const stored = await authority.readInTransaction(tx, tenant);
			const built = bridge.buildFromStoredState({ ...stored, tenantId: tenant, evaluatedAt });
			const scope = { tenantId: tenant, actor: subject };
			const resolved = await projection.identity.resolvePrincipalInTransaction({
				executor: tx,
				tenantId: tenant,
				subject,
			});
			const principal = captureResolvedPrincipal(scope, subject, resolved.principal);
			const allowed = new Set<string>();
			if (!principal) return allowed;
			const ids = await tx.query("SELECT id FROM document WHERE tenant_id = $1", [tenant]);
			for (const row of ids.rows) {
				const id = row.id as string;
				const loaded = await readAuthorizationAccessInTransaction(context, tx, {
					tenantId: tenant,
					resourceId: id,
					requiredEligibleSubjects: [subject],
					requestingPrincipals: requestingPrincipals(principal),
				});
				if (!loaded) continue;
				const decision = evaluateLoadedAccess(
					built.runtime.access,
					scope,
					{ resource: { type: "document", id }, action: "read" },
					principal,
					loaded.evaluation,
				);
				if (decision.allowed) allowed.add(id);
			}
			return allowed;
		});
	}

	async function collect(
		run: (cursor?: string) => Promise<QueryResult>,
	): Promise<{ ids: string[]; pages: Page[] }> {
		const pages: Page[] = [];
		let cursor: string | undefined;
		for (let index = 0; index < 200; index++) {
			const current = page(await run(cursor));
			pages.push(current);
			if (current.exhausted) break;
			cursor = current.nextCursor;
		}
		return { ids: pages.flatMap((entry) => entry.items.map((item) => item.id)), pages };
	}

	test("construction performs no database I/O", () => {
		const before = recorder.statements.length;
		const connects = recorder.connects;
		factory();
		expect(recorder.statements.length).toBe(before);
		expect(recorder.connects).toBe(connects);
	});

	test("stable-snapshot oracle: the union of all pages is exactly the canonical allow set, in order", async () => {
		const queries = factory();
		const allowed = await oracle(alice);
		expect(allowed.size).toBeGreaterThan(20);
		expect(allowed.size).toBeLessThan(docs.length);
		const keys: Record<string, (doc: Doc) => unknown> = {
			byRank: (doc) => doc.rank,
			byRankDescLast: (doc) => doc.rank,
			byRankAscLast: (doc) => doc.rank,
			byRankDescFirst: (doc) => doc.rank,
			byTitle: (doc) => doc.title,
			byTitleDesc: (doc) => doc.title,
			byBig: (doc) => doc.big,
			byArchived: (doc) => doc.archived,
		};
		for (const definition of QUERIES) {
			for (const limit of [1, 7, 100]) {
				if (limit === 1 && definition.name !== "byRank") continue;
				const tenant = queries.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" });
				const { ids } = await collect((cursor) =>
					tenant.query({ name: definition.name, limit, ...(cursor ? { cursor } : {}) }),
				);
				const expected = docs
					.filter((doc) => allowed.has(doc.id))
					.sort(referenceOrder(definition.sort, keys[definition.name] as (doc: Doc) => unknown))
					.map((doc) => doc.id);
				expect(ids).toEqual(expected);
			}
		}
	}, 120_000);

	test("filters narrow exactly like their typed SQL semantics, with no tenant leak", async () => {
		const allowed = await oracle(alice);
		const tenant = factory().forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" });
		const cases: [unknown[], (doc: Doc) => boolean][] = [
			[[{ field: "rank", op: "gte", value: 10 }], (d) => d.rank !== null && d.rank >= 10],
			[[{ field: "rank", op: "lt", value: 3 }], (d) => d.rank !== null && d.rank < 3],
			[
				[{ field: "rank", op: "in", value: [1, 2, 22] }],
				(d) => [1, 2, 22].includes(d.rank as number),
			],
			[[{ field: "rank", op: "isNull", value: true }], (d) => d.rank === null],
			[[{ field: "small", op: "in", value: [-2, 2] }], (d) => d.small === -2 || d.small === 2],
			[[{ field: "small", op: "eq", value: 100_000 }], () => false],
			[
				[{ field: "big", op: "gt", value: 9_007_199_254_740_980 }],
				(d) => d.big !== null && BigInt(d.big) > 9_007_199_254_740_980n,
			],
			[
				[{ field: "title", op: "lt", value: "a" }],
				(d) => d.title !== null && Buffer.compare(Buffer.from(d.title), Buffer.from("a")) < 0,
			],
			[
				[{ field: "title", op: "gte", value: "é" }],
				(d) => d.title !== null && Buffer.compare(Buffer.from(d.title), Buffer.from("é")) >= 0,
			],
			[[{ field: "title", op: "eq", value: "a'b" }], (d) => d.title === "a'b"],
			[[{ field: "title", op: "eq", value: "'; DROP TABLE document; --" }], () => false],
			[
				[{ field: "status", op: "in", value: ["public", "x' OR '1'='1"] }],
				(d) => d.status === "public",
			],
			[
				[
					{ field: "status", op: "isNull", value: false },
					{ field: "archived", op: "eq", value: true },
				],
				(d) => d.status !== null && d.archived === true,
			],
			[[{ field: "archived", op: "in", value: [false] }], (d) => d.archived === false],
			[
				[
					{ field: "rank", op: "gt", value: 5 },
					{ field: "rank", op: "lt", value: 5 },
				],
				() => false,
			],
		];
		for (const [predicates, keep] of cases) {
			const { ids } = await collect((cursor) =>
				tenant.query({
					name: "byRank",
					limit: 50,
					filters: predicates,
					...(cursor ? { cursor } : {}),
				} as never),
			);
			const expected = docs
				.filter((doc) => allowed.has(doc.id) && keep(doc))
				.sort(referenceOrder(QUERIES[0]?.sort as QueryDefinition["sort"], (doc) => doc.rank))
				.map((doc) => doc.id);
			expect(ids).toEqual(expected);
		}
		const other = await collect((cursor) =>
			factory()
				.forTenant({ tenantId: "t2", actor: alice, sessionBinding: "s" })
				.query({ name: "byRank", limit: 100, ...(cursor ? { cursor } : {}) }),
		);
		expect(other.ids.sort()).toEqual(
			docs
				.slice(0, 40)
				.map((doc) => doc.id)
				.sort(),
		);
	}, 120_000);

	test("trusted context is bound into the canonical check", async () => {
		const queries = factory();
		const eu = await collect((cursor) =>
			queries
				.forTenant({ tenantId: TENANT, actor: bob, context: { region: "eu" }, sessionBinding: "s" })
				.query({ name: "byRank", limit: 100, ...(cursor ? { cursor } : {}) }),
		);
		expect(eu.ids).toHaveLength(docs.length);
		const us = await collect((cursor) =>
			queries
				.forTenant({ tenantId: TENANT, actor: bob, context: { region: "us" }, sessionBinding: "s" })
				.query({ name: "byRank", limit: 100, ...(cursor ? { cursor } : {}) }),
		);
		expect(us.ids).toEqual([]);
	});

	test("an expired or missing identity projection is unavailable, never an empty page", async () => {
		const queries = factory();
		for (const actor of [carol, { type: "user", id: "nobody" }])
			expect(
				await queries
					.forTenant({ tenantId: TENANT, actor, sessionBinding: "s" })
					.query({ name: "byRank" }),
			).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
	});

	test("a check Core cannot make is unavailable; a deny or a binding that cannot be built is skipped", async () => {
		const tenantId = "t3";
		const ghost = JSON.stringify([
			{
				subject: { type: "user", id: "eve" },
				role: "ghost",
				scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
			},
		]);
		await executor.query(
			"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments) VALUES ($1, 'eve', true, 1, $2)",
			[tenantId, ghost],
		);
		for (const [id, rank] of [
			["c1", 1],
			["c2", 2],
			["c3", 3],
		] as const)
			await insertDoc(tenantId, {
				id,
				rank,
				big: null,
				small: null,
				title: null,
				status: "private",
				archived: null,
			});
		await member(tenantId, "c1", alice, "viewer");
		await member(tenantId, "c2", alice, "blocked");
		const queries = factory();
		try {
			// An actor with an unknown role: never a fabricated empty, exhausted page.
			expect(
				await queries
					.forTenant({ tenantId, actor: { type: "user", id: "eve" }, sessionBinding: "s" })
					.query({ name: "byRank" }),
			).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
			const tenant = queries.forTenant({ tenantId, actor: alice, sessionBinding: "s" });
			// c2 is an explicit deny and c3 is not granted: both skipped.
			expect(page(await tenant.query({ name: "byRank" })).items).toEqual([
				{ type: "document", id: "c1" },
			]);
			// A stored membership whose role the sharing definition does not map: no binding can be
			// built for c3, which is the canonical denial, so c3 is skipped and the page succeeds.
			await member(tenantId, "c3", alice, "mystery");
			expect(page(await tenant.query({ name: "byRank" })).items).toEqual([
				{ type: "document", id: "c1" },
			]);
		} finally {
			await executor.query("DELETE FROM document WHERE tenant_id = 't3'");
			await executor.query("DELETE FROM identity_projection WHERE tenant_id = 't3' AND id = 'eve'");
		}
	});

	test("a retired custom role: its resource is omitted and the pages equal what authorize allows", async () => {
		const tenantId = "t7";
		const frank = { type: "user", id: "frank" };
		const ops = { type: "user", id: "ops" };
		for (const subject of [frank, owner])
			await executor.query(
				"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments) VALUES ($1, $2, true, 1, '[]')",
				[tenantId, subject.id],
			);
		const ids = ["r1", "r2", "r3", "r4"];
		for (const [index, id] of ids.entries())
			await insertDoc(tenantId, {
				id,
				rank: index + 1,
				big: null,
				small: null,
				title: null,
				status: "private",
				archived: null,
			});
		// frank reads r1, r2 and r4 through ordinary grants.
		for (const id of ["r1", "r2", "r4"]) await member(tenantId, id, frank, "viewer");
		// The same resolved principals the transaction-local projection gives, for the public
		// operations (authorize, execute) of the same versioned instance.
		const live = await versionedSharing(adapter, store, {
			async resolvePrincipal({ tenantId: tenant, subject }) {
				return {
					eligible: true,
					subject,
					tenantScope: { type: "tenant", id: tenant },
					assignments: [],
					groups: [],
				};
			},
			async matchesInvitationRecipient() {
				return false;
			},
		});
		const queries = factory({ sharing: live });
		const walk = async () => {
			const pages = [];
			let cursor: string | undefined;
			for (let index = 0; index < 20; index++) {
				const current = page(
					await queries
						.forTenant({ tenantId, actor: frank, sessionBinding: "s" })
						.query({ name: "byRank", limit: 1, ...(cursor ? { cursor } : {}) }),
				);
				pages.push(current);
				if (current.exhausted) break;
				cursor = current.nextCursor;
			}
			return pages.flatMap((entry) => entry.items.map((item) => item.id));
		};
		const authorized = async () => {
			const allowed: string[] = [];
			for (const id of ids) {
				const decision = await live
					.forTenant({ tenantId, actor: frank })
					.authorize({ resource: { type: "document", id }, action: "read" });
				if (decision.allowed) allowed.push(id);
			}
			return allowed;
		};
		try {
			const listed = await live.customRoles.list({ tenantId });
			if (!listed.ok) throw new Error("list");
			const defined = await live.customRoles.define({
				tenantId,
				resourceType: "document",
				name: "custom:reader",
				template: "viewer",
				rules: [{ effect: "allow", permission: "document:read" }],
				expectedRevision: listed.revision,
				actor: ops,
			});
			expect(defined.ok).toBe(true);
			const granted = await live.forTenant({ tenantId, actor: owner }).execute({
				kind: "grantRole",
				resource: { type: "document", id: "r3" },
				subject: frank,
				role: "custom:reader",
				idempotencyKey: `grant-custom-${crypto.randomUUID()}`,
			} as never);
			expect(granted.ok).toBe(true);
			// Before the retire, r3 is present, and the pages equal what authorize allows.
			expect(await authorized()).toEqual(ids);
			expect(await walk()).toEqual(ids);
			const current = await live.customRoles.list({ tenantId });
			if (!current.ok) throw new Error("list");
			const removed = await live.customRoles.remove({
				tenantId,
				resourceType: "document",
				name: "custom:reader",
				expectedRevision: current.revision,
				actor: ops,
			});
			expect(removed.ok).toBe(true);
			// After it: authorize denies r3 alone, and every page succeeds without r3.
			const allowed = await authorized();
			expect(allowed).toEqual(["r1", "r2", "r4"]);
			expect(await walk()).toEqual(allowed);
			expect(
				page(
					await queries
						.forTenant({ tenantId, actor: frank, sessionBinding: "s" })
						.query({ name: "byRank" }),
				).items.map((item) => item.id),
			).toEqual(allowed);
		} finally {
			await executor.query("DELETE FROM document WHERE tenant_id = 't7'");
			await executor.query("DELETE FROM identity_projection WHERE tenant_id = 't7'");
		}
	}, 60_000);

	test("one page is one read-only SERIALIZABLE transaction on one connection, with bounded statements and no DML", async () => {
		const before = recorder.statements.length;
		const connects = recorder.connects;
		const result = await factory()
			.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
			.query({ name: "byRank", limit: 100 });
		expect(result.ok).toBe(true);
		expect(recorder.connects).toBe(connects + 1);
		const statements = recorder.statements.slice(before);
		expect(new Set(statements.map((entry) => entry.connection)).size).toBe(1);
		const sql = statements.map((entry) => entry.sql);
		expect(sql[0]).toBe("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
		expect(sql.at(-1)).toBe("COMMIT");
		for (let index = 1; index < sql.length; index += 2)
			expect(sql[index]).toBe(
				"SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)",
			);
		for (const statement of sql)
			expect(statement).not.toMatch(
				/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|LOCK|CREATE|ALTER|DROP)\b|FOR (SHARE|UPDATE)/i,
			);
		expect(sql.filter((statement) => statement.includes("pg_current_snapshot()"))).toHaveLength(1);
		expect(recorder.released.at(-1)).toEqual({ connection: connects + 1, discard: false });
	});

	test("storage profile drift and missing managed state fail the page closed", async () => {
		const base = query("drift");
		const queries = factory({
			queries: [
				{
					...base,
					name: "codeAsInteger",
					filters: {
						code: { column: "code", type: "integer", operators: ["eq"], disclosable: true },
					},
				},
				{ ...base, name: "charColumn", sort: { ...base.sort, column: "legacy", type: "string" } },
				{ ...base, name: "missingColumn", sort: { ...base.sort, column: "nope", type: "integer" } },
				{
					...base,
					name: "titleAsBoolean",
					filters: {},
					sort: { ...base.sort, column: "title", type: "boolean" },
				},
				base,
			],
		});
		const tenant = queries.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" });
		for (const name of ["codeAsInteger", "charColumn", "missingColumn", "titleAsBoolean"])
			expect(await tenant.query({ name })).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		// A source row whose managed sharing state is missing (never initialized).
		await insertDoc(
			"t3",
			{ id: "orphan", rank: 1, big: null, small: null, title: null, status: null, archived: null },
			false,
		);
		const t3 = queries.forTenant({ tenantId: "t3", actor: alice, sessionBinding: "s" });
		expect(await t3.query({ name: "drift" })).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		// An int8 outside the safe integer range is corruption of this profile, never rounded.
		await executor.query("DELETE FROM document WHERE tenant_id = 't3'");
		await insertDoc("t3", {
			id: "huge",
			rank: 1,
			big: "9007199254740993",
			small: null,
			title: null,
			status: null,
			archived: null,
		});
		await member("t3", "huge", alice, "viewer");
		expect(await t3.query({ name: "drift" })).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		await executor.query("UPDATE document SET big = 9007199254740991 WHERE tenant_id = 't3'");
		expect(page(await t3.query({ name: "drift" })).items).toEqual([
			{ type: "document", id: "huge" },
		]);
		await executor.query("DELETE FROM document WHERE tenant_id = 't3'");
	});

	test("grants, revocations and policy changes between pages", async () => {
		const tenantId = "t3";
		for (const id of ["p1", "p2", "p3", "p4"]) {
			await insertDoc(tenantId, {
				id,
				rank: Number(id.slice(1)),
				big: null,
				small: null,
				title: null,
				status: "private",
				archived: null,
			});
			await member(tenantId, id, alice, "viewer");
		}
		const queries = factory();
		const tenant = queries.forTenant({ tenantId, actor: alice, sessionBinding: "s" });
		const first = page(await tenant.query({ name: "byRank", limit: 1 }));
		expect(first.items).toEqual([{ type: "document", id: "p1" }]);
		// Revoke p2 and expire p3's grant at the database clock; ordinary changes never restart.
		await executor.query(
			"DELETE FROM document_rolebook_member WHERE tenant_id = 't3' AND resource_id = 'p2'",
		);
		await executor.query(
			"UPDATE document_rolebook_member SET expires_at = now() - interval '1 millisecond' WHERE tenant_id = 't3' AND resource_id = 'p3'",
		);
		const second = page(
			await tenant.query({ name: "byRank", limit: 1, cursor: first.nextCursor as string }),
		);
		expect(second.items).toEqual([{ type: "document", id: "p4" }]);
		// A published policy change restarts outstanding cursors.
		const third = page(await tenant.query({ name: "byRank", limit: 1 }));
		const changed = definePolicy({
			...policy,
			version: "2",
			roles: { ...policy.roles, viewer: { scope: "document", rules: [] } },
		} as never);
		const ops = { type: "user", id: "ops" };
		const saved = await sharing.policies.saveDraft({ policy: changed, actor: ops });
		if (!saved.ok) throw new Error("draft");
		const published = await sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: sharing.current().generation,
			actor: ops,
		});
		expect(published.ok).toBe(true);
		try {
			expect(
				await tenant.query({ name: "byRank", limit: 1, cursor: third.nextCursor as string }),
			).toEqual({
				ok: false,
				code: "CURSOR_STALE_RESTART",
			});
			expect(page(await tenant.query({ name: "byRank", limit: 100 })).items).toEqual([]);
		} finally {
			const restored = await sharing.policies.saveDraft({ policy, actor: ops });
			await sharing.policies.publish({
				digest: restored.ok ? restored.digest : "",
				expectedGeneration: sharing.current().generation,
				actor: ops,
			});
			await executor.query("DELETE FROM document WHERE tenant_id = 't3'");
		}
		// Generation 3 republishes generation 1's content: the original cursor is valid again.
		expect(
			(await tenant.query({ name: "byRank", limit: 1, cursor: third.nextCursor as string })).ok,
		).toBe(true);
	}, 60_000);

	test("a revocation committed between candidate fetch and hydration does not change the page's snapshot", async () => {
		const tenantId = "t3";
		await insertDoc(tenantId, {
			id: "snap",
			rank: 1,
			big: null,
			small: null,
			title: null,
			status: "private",
			archived: null,
		});
		await member(tenantId, "snap", alice, "viewer");
		const tenant = factory().forTenant({ tenantId, actor: alice, sessionBinding: "s" });
		let revoked = false;
		recorder.afterQuery = async (sql) => {
			if (revoked || !sql.includes("rolebook_tenant")) return;
			revoked = true;
			// Another connection commits the revocation while the page is between its reads.
			await pool.query(
				`DELETE FROM ${schema}.document_rolebook_member WHERE tenant_id = 't3' AND resource_id = 'snap'`,
			);
		};
		try {
			const during = page(await tenant.query({ name: "byRank" }));
			expect(revoked).toBe(true);
			expect(during.items).toEqual([{ type: "document", id: "snap" }]);
		} finally {
			delete recorder.afterQuery;
		}
		expect(page(await tenant.query({ name: "byRank" })).items).toEqual([]);
		await executor.query("DELETE FROM document WHERE tenant_id = 't3'");
	});

	test("a serialization failure is unavailable and never retried", async () => {
		const before = recorder.statements.length;
		recorder.fail = (sql) =>
			sql.includes("rolebook_tenant")
				? Object.assign(new Error("could not serialize"), { code: "40001" })
				: undefined;
		try {
			const result = await factory()
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
				.query({ name: "byRank" });
			expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		} finally {
			delete recorder.fail;
		}
		const released = recorder.released.length;
		await waitFor(() => recorder.released.length > released);
		const sql = recorder.statements.slice(before).map((entry) => entry.sql);
		expect(sql.filter((statement) => statement.startsWith("BEGIN"))).toHaveLength(1);
		expect(sql.at(-1)).toBe("ROLLBACK");
		expect(recorder.released.at(-1)?.discard).toBe(true);
	});

	test("a statement that outlives the deadline: unavailable at once, connection discarded after it settles", async () => {
		const slow = {
			async resolveQueryPrincipalInTransaction(
				input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
			) {
				await input.executor.query("SELECT pg_sleep(4)");
				return projection.identity.resolveQueryPrincipalInTransaction(input);
			},
		};
		const before = recorder.released.length;
		const started = performance.now();
		const result = await factory({ identity: slow })
			.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
			.query({ name: "byRank" });
		expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		// Generous bound: the server-side statement_timeout ends the sleep near the page deadline.
		expect(performance.now() - started).toBeLessThan(3_900);
		await waitFor(() => recorder.released.length > before);
		expect(recorder.released.at(-1)?.discard).toBe(true);
	}, 20_000);

	test("resolveQueryPrincipalInTransaction judges expiry by the supplied instant", async () => {
		await executor.query(
			"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments, expires_at) VALUES ('t9', 'dave', true, 1, '[]', '2030-01-01T00:00:00.000Z')",
		);
		const dave = { type: "user", id: "dave" };
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			const at = async (evaluatedAt: string) =>
				(
					await projection.identity.resolveQueryPrincipalInTransaction({
						executor: tx,
						tenantId: "t9",
						subject: dave,
						evaluatedAt,
					})
				).principal.eligible;
			expect(await at("2029-12-31T23:59:59.999Z")).toBe(true);
			expect(await at("2030-01-01T00:00:00.000Z")).toBe(false);
			// The existing method still uses the transaction time (now, before 2030).
			expect(
				(
					await projection.identity.resolvePrincipalInTransaction({
						executor: tx,
						tenantId: "t9",
						subject: dave,
					})
				).principal.eligible,
			).toBe(true);
			const resolved = await projection.identity.resolveQueryPrincipalInTransaction({
				executor: tx,
				tenantId: "t9",
				subject: dave,
				evaluatedAt: "2029-01-01T00:00:00.000Z",
			});
			expect(resolved.authority).toBe("complete-local-projection");
			expect(resolved.expiryDependencies).toEqual(["2030-01-01T00:00:00.000000Z"]);
			expect(resolved.revisions).toHaveLength(1);
			await expect(
				projection.identity.resolveQueryPrincipalInTransaction({
					executor: tx,
					tenantId: "t9",
					subject: dave,
					evaluatedAt: "2029-01-01",
				}),
			).rejects.toThrow();
		});
	});

	test("the documented index serves the keyset statement", async () => {
		const { candidateStatement } = await import("../src/authorized-queries.js");
		const definition = QUERIES[0] as QueryDefinition;
		const compiled = {
			definition,
			queryDigest: "0".repeat(64),
			filterColumns: Object.values(definition.filters).map(({ column, type }) => ({
				column,
				type,
			})),
		} as never;
		const statement = candidateStatement({
			tenantId: TENANT,
			query: compiled,
			predicates: [],
			after: { null: false, value: 3, id: "doc-1" },
			limit: 200,
		});
		// Fresh statistics, as autovacuum would produce, so the plan does not depend on test order.
		await executor.query("ANALYZE document");
		const plan = await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			// Steer the planner away from scans that cannot return rows in index order, so the plan
			// shows whether the index alone serves the keyset order (no Sort node).
			await tx.query("SET LOCAL enable_seqscan = off");
			await tx.query("SET LOCAL enable_bitmapscan = off");
			const explained = await tx.query(`EXPLAIN ${statement.sql}`, statement.values);
			return explained.rows.map((row) => String(row["QUERY PLAN"])).join("\n");
		});
		expect(plan).toContain("document_query_rank");
		expect(plan).not.toMatch(/\bSort\b/);
	});

	test("close never closes the caller's pool and is idempotent", async () => {
		const queries = factory();
		await queries.close();
		await queries.close();
		expect(
			await queries
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
				.query({ name: "byRank" }),
		).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		expect((await executor.query("SELECT 1 AS one")).rows[0]?.one).toBe(1);
	});

	describe("leases, concurrency and close against a gated pool", () => {
		const gated: Recorder = { statements: [], released: [], connects: 0 };
		const gatedExecutor = createPgExecutor(recordingSource(pool, gated));
		const gatedStore = createPostgresPolicyStore({ executor: gatedExecutor, schema });
		const gatedAdapter = createPostgresSharingAdapter({
			executor: gatedExecutor,
			resource: descriptor,
			fencePolicy,
			lockEligibleSubjects: projection.lockEligibleSubjects,
		});
		let gatedSharing: VersionedResourceSharing<SharingResourceConfigurations>;
		beforeAll(async () => {
			gatedSharing = await versionedSharing(gatedAdapter, gatedStore);
		});
		const gatedFactory = () =>
			createPostgresAuthorizedQueries({
				adapter: gatedAdapter,
				sharing: gatedSharing,
				identity: projection.identity,
				queries: QUERIES,
				listingCursorKey: CURSOR_KEY,
				environmentId: "pg-test",
			});

		test("32 pages per factory including abandoned ones; late connections are discarded without BEGIN; close reports unconfirmed cleanup", async () => {
			let open!: () => void;
			gated.gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			const base = gated.connects;
			gated.statements = [];
			gated.released = [];
			const queries = gatedFactory();
			const tenant = queries.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" });
			const running = Array.from({ length: 32 }, () => tenant.query({ name: "byRank" }));
			await waitFor(() => gated.connects === base + 32);
			expect(await tenant.query({ name: "byRank" })).toEqual({
				ok: false,
				code: "QUERY_UNAVAILABLE",
			});
			expect(gated.connects).toBe(base + 32);
			for (const result of await Promise.all(running))
				expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
			// Abandoned but unsettled pages still hold every slot.
			expect(await tenant.query({ name: "byRank" })).toEqual({
				ok: false,
				code: "QUERY_UNAVAILABLE",
			});
			expect(gated.connects).toBe(base + 32);
			const closing = queries.close();
			expect(await closing.catch((error: unknown) => error)).toBeInstanceOf(QueryCloseError);
			// Release the late connections; once they have been discarded, a later close resolves.
			open();
			await waitFor(() => gated.released.length === 32);
			await queries.close();
			delete gated.gate;
			expect(gated.statements).toEqual([]);
			expect(gated.released).toHaveLength(32);
			expect(gated.released.every((entry) => entry.discard)).toBe(true);
			// The caller's pool is still usable, and a fresh factory serves pages.
			expect(
				page(
					await gatedFactory()
						.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
						.query({ name: "byRank" }),
				).items.length,
			).toBeGreaterThan(0);
		}, 30_000);
	});

	describe("construction refuses missing or mismatched capabilities", () => {
		test("each invalid capability throws QueryConfigurationError", async () => {
			const unchecked = createPostgresSharingAdapter({
				executor: { query: executor.query, transaction: executor.transaction },
				resource: descriptor,
				fencePolicy,
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			const unfenced = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			const otherPrefix = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				fencePolicy: createPostgresPolicyFence({ tablePrefix: "other" }),
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			// v3: same prefix, other schema (equal numbers there) — and a legacy fence with no
			// known issuer — are never the policy store's issuer.
			const otherSchema = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				fencePolicy: createPostgresPolicyFence({ schema: `${schema}_other` }),
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			const legacyFence = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				fencePolicy: createPostgresPolicyFence(),
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			const legacyStore = await versionedSharing(
				legacyFence,
				createPostgresPolicyStore({ executor }),
			);
			const uuidKeys = createPostgresSharingAdapter({
				executor,
				resource: { ...descriptor, resourceSqlType: "uuid" as const },
				fencePolicy,
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			const qualified = createPostgresSharingAdapter({
				executor,
				resource: { ...descriptor, table: [schema, "document"] },
				fencePolicy,
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			const otherExecutorStore = createPostgresPolicyStore({
				executor: createPgExecutor(
					recordingSource(pool, { statements: [], released: [], connects: 0 }),
				),
			});
			const sharingOtherStore = await versionedSharing(adapter, otherExecutorStore);
			const sharingForQualified = await versionedSharing(qualified);
			const sharingForUuid = await versionedSharing(uuidKeys);
			const invalid: Record<string, unknown>[] = [
				{ adapter: {} },
				{ adapter: unchecked },
				{ adapter: unfenced },
				{ adapter: otherPrefix },
				{ adapter: otherSchema },
				{ adapter: legacyFence },
				{ adapter: legacyFence, sharing: legacyStore },
				{ sharing: {} },
				{ sharing: sharingOtherStore },
				{ adapter: qualified, sharing: sharingForQualified },
				{ adapter: uuidKeys, sharing: sharingForUuid },
				{ identity: {} },
				{
					identity: {
						resolvePrincipalInTransaction: projection.identity.resolvePrincipalInTransaction,
					},
				},
				{ listingCursorKey: undefined },
				{ environmentId: "env.prod" },
				{ queries: [] },
				{ queries: [{ ...QUERIES[0], table: "other_table" }] },
				{ queries: [{ ...QUERIES[0], idColumn: "code" }] },
				{ queries: [{ ...QUERIES[0], resourceType: "workspace" }] },
				{ extra: true },
			];
			for (const overrides of invalid)
				expect(() => factory(overrides)).toThrow(QueryConfigurationError);
			expect(() => createPostgresAuthorizedQueries(undefined as never)).toThrow(
				QueryConfigurationError,
			);
			const { listingCursorKey: _key, ...missing } = {
				adapter,
				sharing,
				identity: projection.identity,
				queries: QUERIES,
				listingCursorKey: CURSOR_KEY,
				environmentId: "pg-test",
			};
			expect(() => createPostgresAuthorizedQueries(missing as never)).toThrow(
				QueryConfigurationError,
			);
			try {
				factory({ adapter: {} });
			} catch (error) {
				expect(error).toMatchObject({
					name: "QueryConfigurationError",
					code: "QUERY_CONFIGURATION_INVALID",
					message: "Invalid authorized query configuration",
				});
				expect((error as Error).cause).toBeUndefined();
			}
		}, 60_000);
	});
});
