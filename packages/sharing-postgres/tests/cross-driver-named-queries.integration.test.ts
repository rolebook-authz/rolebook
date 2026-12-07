/**
 * Named authorized queries across both first-party drivers: the same registry, request and data on
 * a real PostgreSQL server and on a real SQLite file served by real worker threads give the same
 * pages, cursors bound to the same effective policy digest (the one current-state inspection
 * reports), and the same restart behaviour when that policy changes.
 *
 * The SQLite driver is loaded at run time from its sibling workspace's source, with the minimal
 * local types below. It is a test-only load: a package dependency would create a workspace cycle
 * (`@rolebook/sharing-sqlite` already depends on `@rolebook/teams`, which depends on this
 * package), a static import would pull another package's sources into this package's type
 * program, and bunfig.toml keeps those files out of this package's coverage. The named-query
 * cursor sealer is likewise loaded from `@rolebook/sharing`'s source, only to read the policy
 * digest a cursor is bound to.
 *
 * bun:test's `expect(promise).resolves/rejects` can hang while a worker's messages are pending, so
 * every promise is settled with a plain `await` first and asserted afterwards.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	type PolicyStore,
	type SharingAdapter,
	type SharingResourceConfigurations,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import { computeEffectivePolicyDigest } from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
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
	type QueryDefinition,
	type QueryResult,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

/** What this test uses of `@rolebook/sharing-sqlite`, loaded from its source at run time. */
interface SqliteExecutor {
	query(sql: string, values?: readonly unknown[]): Promise<unknown>;
	close(): Promise<void>;
}
/** The worker host seam of the SQLite executor (`src/bun-query-host.ts`). */
interface WorkerHandle {
	post(message: string): void;
	terminate(): void;
	ref(): void;
	unref(): void;
}
type WorkerHost = (filename: string, events: unknown) => WorkerHandle;
interface SqliteDriverModule {
	createBunSqliteQueryExecutor(options: {
		filename: string;
		maxConnections?: number;
	}): SqliteExecutor;
	/** Internal: the same executor on a given worker host, used here to count worker messages. */
	createBunSqliteQueryExecutorWithHost(
		options: { filename: string; maxConnections?: number },
		host: WorkerHost,
	): SqliteExecutor;
	bunQueryWorkerHost: WorkerHost;
	applyResourceSharingMigrations(executor: SqliteExecutor, resource: unknown): Promise<unknown>;
	applyPolicyStoreMigrations(executor: SqliteExecutor): Promise<unknown>;
	createSqliteLocalIdentityProjection(options: { table: string }): {
		identity: unknown;
		lockEligibleSubjects: unknown;
	};
	createSqlitePolicyStore(options: { executor: SqliteExecutor }): PolicyStore;
	createSqlitePolicyFence(): unknown;
	createSqliteSharingAdapter(options: Record<string, unknown>): SharingAdapter;
	createSqliteAuthorizedQueries(
		options: Record<string, unknown>,
	): ReturnType<typeof createPostgresAuthorizedQueries>;
}
interface CursorSealer {
	unseal(
		cursor: string,
		scope: { environmentId: string; tenantId: string; actor: { type: string; id: string } },
	): string;
}
const source = (path: string) => new URL(path, import.meta.url).href;
async function loadSqliteDriver(): Promise<SqliteDriverModule> {
	const root = await import(source("../../sharing-sqlite/src/index.ts"));
	const bunQuery = await import(source("../../sharing-sqlite/src/bun-query.ts"));
	const executor = await import(source("../../sharing-sqlite/src/bun-query-executor.ts"));
	const host = await import(source("../../sharing-sqlite/src/bun-query-host.ts"));
	return { ...root, ...bunQuery, ...executor, ...host } as SqliteDriverModule;
}
async function loadCursorSealer(key: string): Promise<CursorSealer> {
	const cursors = (await import(source("../../sharing/src/cursors.ts"))) as {
		createNamedQueryCursorSealer(value: unknown): CursorSealer;
	};
	return cursors.createNamedQueryCursorSealer(key);
}
const LONG = 120_000;
const CURSOR_KEY = generateListingCursorKey();
const ENVIRONMENT = "cross-driver";
const TENANT = "t1";
const alice = Object.freeze({ type: "user", id: "alice" });
const owner = Object.freeze({ type: "user", id: "owner" });
const design = Object.freeze({ type: "team", id: "design" });
const ops = Object.freeze({ type: "user", id: "ops" });

type Page = Extract<QueryResult, { ok: true }>["page"];
const page = (result: QueryResult): Page => {
	if (!result.ok) throw new Error(`expected a page, got ${result.code}`);
	return result.page;
};

const policyDocument = {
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
	},
};
const policy = definePolicy(policyDocument as never);

const filters = {
	rank: {
		column: "rank",
		type: "integer",
		operators: ["eq", "in", "gt", "gte", "lt", "lte", "isNull"],
		disclosable: true,
	},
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

const query = (name: string, sort: Partial<QueryDefinition["sort"]>): QueryDefinition => ({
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
});

/** Every supported sort type, in both directions and both null placements. */
const SORTS = [
	["rank", "integer"],
	["title", "string"],
	["archived", "boolean"],
] as const;
const PLACEMENTS = [
	["asc", "first"],
	["asc", "last"],
	["desc", "first"],
	["desc", "last"],
] as const;
const WALK_QUERIES: readonly QueryDefinition[] = SORTS.flatMap(([column, type]) =>
	PLACEMENTS.map(([direction, nulls]) =>
		query(`walk_${column}_${direction}_${nulls}`, { column, type, direction, nulls }),
	),
);

/** One registry for both drivers. */
const QUERIES: readonly QueryDefinition[] = [
	query("byRank", {}),
	query("byRankDescLast", { direction: "desc", nulls: "last" }),
	query("byTitleAscLast", { column: "title", type: "string", nulls: "last" }),
	query("byArchivedDescFirst", { column: "archived", type: "boolean", direction: "desc" }),
	...WALK_QUERIES,
];

const REQUESTS: readonly { readonly filters: readonly unknown[] }[] = [
	{ filters: [] },
	{ filters: [{ field: "rank", op: "gte", value: 3 }] },
	{ filters: [{ field: "title", op: "in", value: ["alpha", "été", "\u{1F600}", "a'b"] }] },
	{ filters: [{ field: "archived", op: "eq", value: true }] },
	{
		filters: [
			{ field: "status", op: "isNull", value: false },
			{ field: "title", op: "gt", value: "Z" },
		],
	},
];

interface Doc {
	readonly id: string;
	readonly rank: number | null;
	readonly title: string | null;
	readonly status: string | null;
	readonly archived: boolean | null;
}

const TITLES = ["alpha", "Alpha", "beta", "été", "zeta", "\u{1F600}", "～", "a'b", "", "Z"];
const ID_SHAPES = ["doc", "Doc", "dé", "d\u{1F600}", "D-", "d～"];
const DOCS: readonly Doc[] = Array.from({ length: 90 }, (_, index) => ({
	id: `${ID_SHAPES[index % ID_SHAPES.length]}-${(index * 7919) % 1009}`,
	rank: index % 9 === 0 ? null : (index * 31) % 7,
	title: index % 12 === 0 ? null : (TITLES[index % TITLES.length] as string),
	status: index % 6 === 0 ? null : index % 3 === 0 ? "public" : "private",
	archived: index % 7 === 0 ? null : index % 2 === 0,
}));
const DAY = 86_400_000;
/** The memberships of every resource, the same on both drivers: grants, denies and expiries. */
function memberships(index: number): { subject: ResourceRef; role: string; expiresIn?: number }[] {
	const rows: { subject: ResourceRef; role: string; expiresIn?: number }[] = [];
	if (index % 11 === 0) rows.push({ subject: alice, role: "blocked" });
	else if (index % 13 === 0) rows.push({ subject: alice, role: "viewer", expiresIn: -DAY });
	else if (index % 17 === 0) rows.push({ subject: alice, role: "viewer", expiresIn: DAY });
	else if (index % 5 === 0) rows.push({ subject: alice, role: "viewer" });
	if (index % 23 === 0) rows.push({ subject: design, role: "blocked" });
	else if (index % 4 === 0) rows.push({ subject: design, role: "viewer" });
	return rows;
}

const ALICE_ASSIGNMENTS = JSON.stringify([
	{
		subject: alice,
		role: "ws_reader",
		scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
	},
]);

const descriptor = {
	resourceType: "document",
	table: "document",
	tenantColumn: "tenant_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "document", id: String(row.id) }, [{ type: "workspace", id: "ws" }], {
			status: (row.status ?? null) as string | null,
		}),
};

/** Inspection on both instances: owners may explain; nothing is limited or kept. */
const inspection = Object.freeze({
	audit: { append: async () => {} },
	limiter: { acquire: async () => ({ allowed: true as const, release: () => {} }) },
});

async function versionedSharing(
	adapter: SharingAdapter,
	policyStore: PolicyStore,
): Promise<VersionedResourceSharing<SharingResourceConfigurations>> {
	return (await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				document: {
					adapter,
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
		// Only inspection resolves principals through this adapter; named-query pages use the
		// transaction-local projection.
		identity: {
			async resolvePrincipal({ tenantId, subject }: { tenantId: string; subject: ResourceRef }) {
				return {
					eligible: true,
					subject,
					tenantScope: { type: "tenant", id: tenantId },
					assignments: [],
				};
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: createHmacInvitationTokens(CURSOR_KEY),
		inspection,
	} as never)) as unknown as VersionedResourceSharing<SharingResourceConfigurations>;
}

interface Driver {
	readonly name: string;
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	readonly queries: ReturnType<typeof createPostgresAuthorizedQueries>;
	/** Another factory over the same adapter, sharing and identity, with other cursor options. */
	make(options: {
		readonly environmentId?: string;
		readonly listingCursorKey?: readonly string[];
	}): ReturnType<typeof createPostgresAuthorizedQueries>;
}

/** Independent reference total order: null rank, value (UTF-8 bytes for strings), ID bytes. */
function referenceOrder(sort: QueryDefinition["sort"]) {
	const key = (doc: Doc) => doc[sort.column as "rank" | "title" | "archived"];
	return (a: Doc, b: Doc): number => {
		const av = key(a);
		const bv = key(b);
		if ((av === null) !== (bv === null))
			return (av === null ? -1 : 1) * (sort.nulls === "first" ? 1 : -1);
		if (av !== null && bv !== null) {
			const order =
				typeof av === "string"
					? Buffer.compare(Buffer.from(av, "utf8"), Buffer.from(bv as string, "utf8"))
					: Number(av) - Number(bv);
			if (order !== 0) return Math.sign(order) * (sort.direction === "asc" ? 1 : -1);
		}
		return Buffer.compare(Buffer.from(a.id, "utf8"), Buffer.from(b.id, "utf8"));
	};
}

const ALICE = Object.freeze({ tenantId: TENANT, actor: alice, sessionBinding: "s" });

/**
 * Walk one query to the end, `limit` items a page, asking `schedule(pageIndex)` which driver serves
 * each page; every page after the first resumes the previous page's cursor.
 */
async function walk(
	schedule: (pageIndex: number) => Driver,
	name: string,
	limit = 3,
): Promise<string[]> {
	const ids: string[] = [];
	let cursor: string | undefined;
	for (let index = 0; index < 200; index++) {
		const current = page(
			await schedule(index)
				.queries.forTenant(ALICE)
				.query({ name, limit, ...(cursor ? { cursor } : {}) }),
		);
		ids.push(...current.items.map((item) => item.id));
		if (current.exhausted) return ids;
		cursor = current.nextCursor;
	}
	throw new Error("the walk did not end");
}

async function collect(driver: Driver, name: string, request: { filters: readonly unknown[] }) {
	const tenant = driver.queries.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" });
	const pages: Page[] = [];
	let cursor: string | undefined;
	for (let index = 0; index < 100; index++) {
		const current = page(
			await tenant.query({
				name,
				limit: 4,
				filters: request.filters,
				...(cursor ? { cursor } : {}),
			} as never),
		);
		pages.push(current);
		if (current.exhausted) break;
		cursor = current.nextCursor;
	}
	return pages.map((entry) => ({
		items: entry.items,
		exhausted: entry.exhausted,
		completion: entry.completion,
	}));
}

/** The effective policy digest a named-query cursor is bound to, read by opening the cursor. */
async function cursorPolicyDigest(cursor: string): Promise<string> {
	const sealer = await loadCursorSealer(CURSOR_KEY);
	const payload = JSON.parse(
		sealer.unseal(cursor, { environmentId: ENVIRONMENT, tenantId: TENANT, actor: alice }),
	) as { readonly policyDigest: string };
	return payload.policyDigest;
}

async function publish(
	sharing: VersionedResourceSharing<SharingResourceConfigurations>,
	document: unknown,
) {
	const saved = await sharing.policies.saveDraft({
		policy: definePolicy(document as never),
		actor: ops,
	});
	if (!saved.ok) throw new Error("draft refused");
	const published = await sharing.policies.publish({
		digest: saved.digest,
		expectedGeneration: sharing.current().generation,
		actor: ops,
	});
	if (!published.ok) throw new Error("publish refused");
}

suite("named authorized queries: PostgreSQL and SQLite agree", () => {
	const schema = `cross_driver_${crypto.randomUUID().replaceAll("-", "")}`;
	// PostgreSQL needs an explicit hierarchy control profile for the unqualified table.
	const pgDescriptor = { ...descriptor, hierarchyControl: { schema } };
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 6,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	const directory = mkdtempSync(join(tmpdir(), "rolebook-cross-driver-"));
	const filename = join(directory, "queries.db");
	let writer: Database;
	let sqliteExecutor: SqliteExecutor | undefined;
	let pg: Driver;
	let lite: Driver;
	/** Every statement the PostgreSQL pool runs and every message posted to a SQLite worker. */
	const sent = { postgres: 0, sqlite: 0 };
	const countingPool = {
		async connect(): Promise<PgPoolConnection> {
			const client = await pool.connect();
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(sql, values) {
					sent.postgres += 1;
					return client.query(sql, values ? [...values] : undefined);
				},
				release(error) {
					client.release(error);
				},
			};
		},
	};

	beforeAll(async () => {
		// PostgreSQL.
		const executor = createPgExecutor(countingPool);
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(
			"CREATE TABLE document (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, rank integer, title text, status varchar(20), archived boolean, PRIMARY KEY (tenant_id, id))",
		);
		await executor.query(
			"CREATE TABLE identity_projection (tenant_id text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL, expires_at timestamptz, subject_type text NOT NULL DEFAULT 'user', groups jsonb NOT NULL DEFAULT '[]', attributes jsonb NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, subject_type, id))",
		);
		for (const migration of createResourceSharingMigrations(pgDescriptor))
			await executor.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		await executor.query(
			"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments, groups) VALUES ($1, 'alice', true, 1, $2, $3)",
			[TENANT, ALICE_ASSIGNMENTS, JSON.stringify([design])],
		);
		// The inspecting owner, whose eligibility the adapter's own reads fence.
		await executor.query(
			"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments) VALUES ($1, 'owner', true, 1, '[]')",
			[TENANT],
		);
		const pgProjection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
		const pgStore = createPostgresPolicyStore({ executor, schema });
		const pgAdapter = createPostgresSharingAdapter({
			executor,
			resource: pgDescriptor,
			fencePolicy: createPostgresPolicyFence({ schema }),
			lockEligibleSubjects: pgProjection.lockEligibleSubjects,
		});
		// SQLite.
		const sqlite = await loadSqliteDriver();
		writer = new Database(filename);
		writer.run("PRAGMA journal_mode = WAL");
		writer.run("PRAGMA foreign_keys = ON");
		writer.run(
			"CREATE TABLE document (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, rank INTEGER, title TEXT, status TEXT, archived INTEGER, PRIMARY KEY (tenant_id, id))",
		);
		writer.run(
			"CREATE TABLE identity_projection (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL, eligible INTEGER NOT NULL, revision INTEGER NOT NULL, assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))",
		);
		writer
			.prepare(
				"INSERT INTO identity_projection VALUES (?, 'user', 'alice', 1, 1, ?, ?, '{}', NULL)",
			)
			.run(TENANT, ALICE_ASSIGNMENTS, JSON.stringify([design]));
		writer
			.prepare(
				"INSERT INTO identity_projection VALUES (?, 'user', 'owner', 1, 1, '[]', '[]', '{}', NULL)",
			)
			.run(TENANT);
		const countingHost: WorkerHost = (target, events) => {
			const handle = sqlite.bunQueryWorkerHost(target, events);
			return {
				...handle,
				post(message) {
					sent.sqlite += 1;
					handle.post(message);
				},
			};
		};
		const liteExecutor = sqlite.createBunSqliteQueryExecutorWithHost(
			{ filename, maxConnections: 2 },
			countingHost,
		);
		sqliteExecutor = liteExecutor;
		await sqlite.applyResourceSharingMigrations(liteExecutor, descriptor);
		await sqlite.applyPolicyStoreMigrations(liteExecutor);
		const liteProjection = sqlite.createSqliteLocalIdentityProjection({
			table: "identity_projection",
		});
		const liteStore = sqlite.createSqlitePolicyStore({ executor: liteExecutor });
		const liteAdapter = sqlite.createSqliteSharingAdapter({
			executor: liteExecutor,
			resource: pgDescriptor,
			fencePolicy: sqlite.createSqlitePolicyFence(),
			lockEligibleSubjects: liteProjection.lockEligibleSubjects,
		});
		// The same rows on both.
		const now = Date.now();
		const liteDoc = writer.prepare(
			"INSERT INTO document (tenant_id, id, version, rank, title, status, archived) VALUES (?, ?, '1', ?, ?, ?, ?)",
		);
		const liteOwner = writer.prepare(
			"INSERT INTO document_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES (?, ?, 'user', ?, ?, 'user', 'owner', ?)",
		);
		const liteMember = writer.prepare(
			"INSERT INTO document_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'user', 'owner', ?)",
		);
		for (const [index, doc] of DOCS.entries()) {
			const ownerId = doc.id.endsWith("7") ? alice.id : owner.id;
			await executor.query(
				"INSERT INTO document (tenant_id, id, version, rank, title, status, archived) VALUES ($1, $2, '1', $3, $4, $5, $6)",
				[TENANT, doc.id, doc.rank, doc.title, doc.status, doc.archived],
			);
			await executor.query(
				"INSERT INTO document_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES ($1, $2, 'user', $3, now(), 'user', 'owner')",
				[TENANT, doc.id, ownerId],
			);
			liteDoc.run(
				TENANT,
				doc.id,
				doc.rank,
				doc.title,
				doc.status,
				doc.archived === null ? null : doc.archived ? 1 : 0,
			);
			liteOwner.run(TENANT, doc.id, ownerId, now, crypto.randomUUID());
			for (const member of memberships(index)) {
				const expiresAt = member.expiresIn === undefined ? null : now + member.expiresIn;
				await executor.query(
					"INSERT INTO document_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ($1, $2, $3, $4, $5, now(), 'user', 'owner', $6)",
					[
						TENANT,
						doc.id,
						member.subject.type,
						member.subject.id,
						member.role,
						expiresAt === null ? null : new Date(expiresAt).toISOString(),
					],
				);
				liteMember.run(
					TENANT,
					doc.id,
					member.subject.type,
					member.subject.id,
					member.role,
					now,
					expiresAt,
				);
			}
		}
		const pgSharing = await versionedSharing(pgAdapter, pgStore);
		const liteSharing = await versionedSharing(liteAdapter, liteStore);
		const pgFactory = (options: Parameters<Driver["make"]>[0] = {}) =>
			createPostgresAuthorizedQueries({
				adapter: pgAdapter,
				sharing: pgSharing,
				identity: pgProjection.identity,
				queries: QUERIES,
				listingCursorKey: options.listingCursorKey ?? CURSOR_KEY,
				environmentId: options.environmentId ?? ENVIRONMENT,
			});
		const liteFactory = (options: Parameters<Driver["make"]>[0] = {}) =>
			sqlite.createSqliteAuthorizedQueries({
				adapter: liteAdapter,
				sharing: liteSharing,
				identity: liteProjection.identity,
				queries: QUERIES,
				listingCursorKey: options.listingCursorKey ?? CURSOR_KEY,
				environmentId: options.environmentId ?? ENVIRONMENT,
			});
		pg = { name: "postgres", sharing: pgSharing, queries: pgFactory(), make: pgFactory };
		lite = { name: "sqlite", sharing: liteSharing, queries: liteFactory(), make: liteFactory };
	}, LONG);

	afterAll(async () => {
		try {
			await createPgExecutor(pool).query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
			await sqliteExecutor?.close().catch(() => undefined);
			writer?.close();
			rmSync(directory, { recursive: true, force: true });
		}
	}, LONG);

	test(
		"the same registry, request and data give the same pages on both drivers",
		async () => {
			let nonEmpty = 0;
			for (const definition of QUERIES) {
				for (const request of REQUESTS) {
					const onPostgres = await collect(pg, definition.name, request);
					const onSqlite = await collect(lite, definition.name, request);
					expect({ query: definition.name, request, pages: onSqlite }).toEqual({
						query: definition.name,
						request,
						pages: onPostgres,
					});
					if (onPostgres.some((entry) => entry.items.length > 0)) nonEmpty += 1;
				}
			}
			// The comparison is not vacuous: most combinations return items.
			expect(nonEmpty).toBeGreaterThan(QUERIES.length * 3);
		},
		LONG,
	);

	test(
		"cursors carry the effective policy digest that inspection reports, equal across drivers",
		async () => {
			const digests = async () => {
				const result: Record<string, { cursor: string; inspected: string }> = {};
				for (const driver of [pg, lite]) {
					const first = page(
						await driver.queries
							.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
							.query({ name: "byRank", limit: 1 }),
					);
					const explained = await driver.sharing
						.forTenant({ tenantId: TENANT, actor: owner })
						.explain({
							resource: { type: "document", id: DOCS[1]?.id as string },
							action: "read",
							subject: alice,
						});
					if (!explained.ok) throw new Error(`${driver.name} explain ${explained.code}`);
					result[driver.name] = {
						cursor: await cursorPolicyDigest(first.nextCursor as string),
						inspected: explained.explanation.policyDigest,
					};
				}
				return result;
			};
			const before = await digests();
			const base = computeEffectivePolicyDigest(policy);
			expect(before).toEqual({
				postgres: { cursor: base, inspected: base },
				sqlite: { cursor: base, inspected: base },
			});
			// A tenant custom role is part of the effective policy: the digest moves, identically.
			for (const driver of [pg, lite]) {
				const defined = await driver.sharing.customRoles.define({
					tenantId: TENANT,
					resourceType: "document",
					name: "custom:reader",
					template: "viewer",
					rules: [{ effect: "allow", permission: "document:read" }],
					expectedRevision: "0",
					actor: ops,
				});
				expect(defined.ok).toBe(true);
			}
			try {
				const after = await digests();
				const effective = after.postgres?.cursor as string;
				expect(effective).not.toBe(base);
				expect(after).toEqual({
					postgres: { cursor: effective, inspected: effective },
					sqlite: { cursor: effective, inspected: effective },
				});
			} finally {
				for (const driver of [pg, lite]) {
					const listed = await driver.sharing.customRoles.list({ tenantId: TENANT });
					if (listed.ok)
						await driver.sharing.customRoles.remove({
							tenantId: TENANT,
							resourceType: "document",
							name: "custom:reader",
							expectedRevision: listed.revision,
							actor: ops,
						});
				}
			}
		},
		LONG,
	);

	test(
		"policy-bound cursor behaviour is the same, and one driver's cursor resumes on the other",
		async () => {
			const firstPages: Record<string, Page> = {};
			for (const driver of [pg, lite])
				firstPages[driver.name] = page(
					await driver.queries
						.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
						.query({ name: "byTitleAscLast", limit: 3 }),
				);
			const resume = async (driver: Driver, from: string) =>
				driver.queries.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" }).query({
					name: "byTitleAscLast",
					limit: 3,
					cursor: firstPages[from]?.nextCursor as string,
				});
			const outcomes = async () => {
				const result: Record<string, QueryResult> = {};
				for (const driver of [pg, lite])
					for (const from of ["postgres", "sqlite"])
						result[`${from}->${driver.name}`] = await resume(driver, from);
				return result;
			};
			// Same profile, key, environment, tenant, actor and bindings: every cursor resumes on both
			// drivers at the same position.
			const plain = await outcomes();
			const next = page(plain["postgres->postgres"] as QueryResult).items;
			expect(next.length).toBe(3);
			for (const outcome of Object.values(plain)) expect(page(outcome).items).toEqual(next);
			// A changed effective policy restarts every outstanding cursor on both drivers.
			const changed = {
				...policyDocument,
				version: "2",
				roles: { ...policyDocument.roles, viewer: { scope: "document", rules: [] } },
			};
			for (const driver of [pg, lite]) await publish(driver.sharing, changed);
			try {
				for (const outcome of Object.values(await outcomes()))
					expect(outcome).toEqual({ ok: false, code: "CURSOR_STALE_RESTART" });
			} finally {
				// A new generation whose content equals the original (another version label).
				for (const driver of [pg, lite])
					await publish(driver.sharing, { ...policyDocument, version: "1b" });
			}
			// The effective digest is back to the cursors' one: valid again everywhere.
			for (const outcome of Object.values(await outcomes()))
				expect(page(outcome).items).toEqual(next);
		},
		LONG,
	);
	test(
		"walks that switch drivers between pages return the single-driver order, each key once",
		async () => {
			const schedules: [string, (index: number) => Driver][] = [
				["postgres only", () => pg],
				["sqlite only", () => lite],
				["postgres first, then sqlite", (index) => (index === 0 ? pg : lite)],
				["sqlite first, then postgres", (index) => (index === 0 ? lite : pg)],
				["alternating from postgres", (index) => (index % 2 === 0 ? pg : lite)],
				["alternating from sqlite", (index) => (index % 2 === 0 ? lite : pg)],
			];
			for (const definition of WALK_QUERIES) {
				// The allowed set from one unpaged page per driver (no cursor involved), ordered by an
				// independent reference of the declared total order.
				const allowed = new Set<string>();
				for (const driver of [pg, lite]) {
					const whole = page(
						await driver.queries.forTenant(ALICE).query({ name: definition.name, limit: 100 }),
					);
					expect(whole.exhausted).toBe(true);
					const ids = whole.items.map((item) => item.id);
					if (driver === pg) for (const id of ids) allowed.add(id);
					else expect(new Set(ids)).toEqual(allowed);
				}
				const expected = DOCS.filter((doc) => allowed.has(doc.id))
					.sort(referenceOrder(definition.sort))
					.map((doc) => doc.id);
				// Not vacuous: the walked set has ties on the sort value and null sort values.
				const column = definition.sort.column as "rank" | "title" | "archived";
				const values = DOCS.filter((doc) => allowed.has(doc.id)).map((doc) => doc[column]);
				expect(expected.length).toBeGreaterThan(10);
				expect(values.filter((value) => value === null).length).toBeGreaterThan(0);
				expect(new Set(values).size).toBeLessThan(values.length - 1);
				for (const [label, schedule] of schedules) {
					const ids = await walk(schedule, definition.name);
					expect({ query: definition.name, schedule: label, ids }).toEqual({
						query: definition.name,
						schedule: label,
						ids: expected,
					});
					expect(new Set(ids).size).toBe(ids.length);
				}
			}
		},
		LONG,
	);

	test(
		"a cursor of another environmentId is INVALID_CURSOR on both drivers, with no database statement",
		async () => {
			const name = "walk_rank_asc_first";
			const cursors: string[] = [];
			for (const driver of [pg, lite]) {
				const first = page(await driver.queries.forTenant(ALICE).query({ name, limit: 3 }));
				cursors.push(first.nextCursor as string);
			}
			const otherGeneration = [
				pg.make({ environmentId: "cross-driver-g2" }),
				lite.make({ environmentId: "cross-driver-g2" }),
			];
			const before = { ...sent };
			for (const queries of otherGeneration)
				for (const cursor of cursors)
					expect(await queries.forTenant(ALICE).query({ name, limit: 3, cursor })).toEqual({
						ok: false,
						code: "INVALID_CURSOR",
					});
			// Decided before any database work: not one statement or worker message was sent.
			expect(sent).toEqual(before);
			// The same cursors still resume under their own environment, on either driver.
			for (const driver of [pg, lite])
				for (const cursor of cursors)
					expect((await driver.queries.forTenant(ALICE).query({ name, limit: 3, cursor })).ok).toBe(
						true,
					);
		},
		LONG,
	);

	test(
		"a cursor sealed under a key the other driver does not list is INVALID_CURSOR; listed second, it resumes",
		async () => {
			const name = "walk_title_desc_last";
			const newKey = generateListingCursorKey();
			const pairs: [Driver, Driver][] = [
				[pg, lite],
				[lite, pg],
			];
			for (const [issuer, resumer] of pairs) {
				const first = page(await issuer.queries.forTenant(ALICE).query({ name, limit: 3 }));
				const cursor = first.nextCursor as string;
				const expectedNext = page(
					await issuer.queries.forTenant(ALICE).query({ name, limit: 3, cursor }),
				).items;
				// The resuming factory lists only a new key: the old key's cursor does not open.
				const before = { ...sent };
				expect(
					await resumer
						.make({ listingCursorKey: [newKey] })
						.forTenant(ALICE)
						.query({ name, limit: 3, cursor }),
				).toEqual({ ok: false, code: "INVALID_CURSOR" });
				expect(sent).toEqual(before);
				// Rotation: the new key first (it seals), the old key second (it still opens).
				const rotated = resumer.make({ listingCursorKey: [newKey, CURSOR_KEY] });
				const resumed = page(await rotated.forTenant(ALICE).query({ name, limit: 3, cursor }));
				expect(resumed.items).toEqual(expectedNext);
				// What the rotated factory seals, under the new key, the issuer cannot open yet.
				expect(
					await issuer.queries
						.forTenant(ALICE)
						.query({ name, limit: 3, cursor: resumed.nextCursor as string }),
				).toEqual({ ok: false, code: "INVALID_CURSOR" });
			}
		},
		LONG,
	);
});
