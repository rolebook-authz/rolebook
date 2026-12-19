/**
 * Named authorized queries against real SQLite files and real worker threads. Every page here runs
 * the production driver: the worker executor's query lease, the read-only deferred transaction
 * whose snapshot SCHEMA_SNAPSHOT_SQL opened, the keyset SQL, strict hydration and the shared
 * engine's canonical checks.
 *
 * bun:test's `expect(promise).resolves/rejects` can hang while a worker's messages are pending, so
 * every promise here is settled with a plain `await` first and asserted afterwards.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	captureResolvedPrincipal,
	computeEffectivePolicyDigest,
	evaluateLoadedAccess,
	getVersionedTransactionRuntime,
	type NamedQueryTiming,
	requestingPrincipals,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getSqliteAdapterAuthority } from "../src/adapter.js";
import { SQLITE_CLOCK_MS } from "../src/authorization-clock.js";
import {
	candidateStatement,
	createSqliteAuthorizedQueriesWithTiming,
	decodeStoredValue,
} from "../src/authorized-queries.js";
import {
	createBunSqliteQueryExecutorWithHost,
	runSqliteQueryLease,
} from "../src/bun-query-executor.js";
import { bunQueryWorkerHost, type QueryWorkerHost } from "../src/bun-query-host.js";
import { createBunSqliteQueryExecutor, type SqliteQueryExecutor } from "../src/bun-query.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyPolicyStoreMigrations,
	applyResourceSharingMigrations,
	createSqliteAuthorizedQueries,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	QueryCloseError,
	QueryConfigurationError,
	type QueryDefinition,
	type QueryResult,
	sharingTables,
	type SqliteSharingAdapter,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { getSqlitePolicyAuthority } from "../src/policy-store.js";
import {
	readAuthorizationAccessInTransaction,
	readQueryAccessBatchInTransaction,
} from "../src/reads.js";
import { eventually, nextTurn, rejectionOf } from "./bun-query-support.js";
import { temporaryDirectory } from "./support.js";

const LONG = 120_000;
const CURSOR_KEY = generateListingCursorKey();
const TENANT = "t1";
const alice = Object.freeze({ type: "user", id: "alice" });
const bob = Object.freeze({ type: "user", id: "bob" });
const carol = Object.freeze({ type: "user", id: "carol" });
const owner = Object.freeze({ type: "user", id: "owner" });
const design = Object.freeze({ type: "team", id: "design" });
const UNAVAILABLE = Object.freeze({ ok: false, code: "QUERY_UNAVAILABLE" });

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

/** Every direction and null placement, for an integer, a string and a boolean sort. */
const PLACEMENTS = [
	["AscFirst", "asc", "first"],
	["AscLast", "asc", "last"],
	["DescFirst", "desc", "first"],
	["DescLast", "desc", "last"],
] as const;
const SORTS = [
	["Rank", "rank", "integer"],
	["Title", "title", "string"],
	["Archived", "archived", "boolean"],
] as const;
const QUERIES: readonly QueryDefinition[] = SORTS.flatMap(([label, column, type]) =>
	PLACEMENTS.map(([placement, direction, nulls]) =>
		query(`by${label}${placement}`, { column, type, direction, nulls }),
	),
);
const SORT_KEYS: Record<string, (doc: Doc) => unknown> = {
	rank: (doc) => doc.rank,
	title: (doc) => doc.title,
	archived: (doc) => doc.archived,
};

interface Doc {
	id: string;
	rank: number | null;
	big: number | null;
	small: number | null;
	title: string | null;
	status: string | null;
	archived: boolean | null;
}

const TITLES = ["alpha", "Alpha", "beta", "été", "zeta", "\u{1F600}", "～", "a'b", "", "Z"];
const ID_SHAPES = ["doc", "Doc", "dé", "d\u{1F600}", "D-", "d～"];
function generated(): Doc[] {
	const docs: Doc[] = [];
	for (let index = 0; index < 260; index++) {
		docs.push({
			id: `${ID_SHAPES[index % ID_SHAPES.length]}-${(index * 7919) % 1009}`,
			rank: index % 9 === 0 ? null : (index * 31) % 23,
			big: index % 10 === 0 ? null : 9_007_199_254_740_991 - ((index * 13) % 40),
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
			else order = Number(av) - Number(bv);
			if (order !== 0) return Math.sign(order) * (sort.direction === "asc" ? 1 : -1);
		}
		return Buffer.compare(Buffer.from(a.id, "utf8"), Buffer.from(b.id, "utf8"));
	};
}

interface Posted {
	readonly worker: number;
	readonly op: string;
	readonly token?: string;
	readonly mode?: string;
	readonly sql?: string;
}

/** The production host, recording every message posted to a worker and every lifecycle event. */
function recordingHost() {
	const posts: Posted[] = [];
	const events: string[] = [];
	let workers = 0;
	const state: { beforePost?: (message: Posted) => void } = {};
	const host: QueryWorkerHost = (filename, handlers) => {
		workers += 1;
		const worker = workers;
		events.push("spawn");
		const handle = bunQueryWorkerHost(filename, {
			...handlers,
			exit: () => {
				events.push("exit");
				handlers.exit();
			},
		});
		return {
			...handle,
			post(message) {
				const parsed = JSON.parse(message) as Posted;
				const entry = {
					worker,
					op: parsed.op,
					...(parsed.token === undefined ? {} : { token: parsed.token }),
					...(parsed.mode === undefined ? {} : { mode: parsed.mode }),
					...(parsed.sql === undefined ? {} : { sql: parsed.sql }),
				};
				posts.push(entry);
				state.beforePost?.(entry);
				handle.post(message);
			},
			terminate() {
				events.push("terminate");
				handle.terminate();
			},
		};
	};
	return { host, posts, events, state };
}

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
const tables = sharingTables(descriptor);

const APPLICATION_TABLES = [
	// Case-insensitive value columns: the driver's comparisons and order must still be binary, so
	// a missing explicit COLLATE BINARY would change results these tests check. (The adapter itself
	// requires BINARY tenant and ID columns.)
	`CREATE TABLE document (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL,
	 rank INTEGER, big INTEGER, small INTEGER, title TEXT COLLATE NOCASE, status TEXT COLLATE NOCASE,
	 archived INTEGER, code TEXT, score REAL,
	 rank_copy INTEGER GENERATED ALWAYS AS (rank) VIRTUAL, PRIMARY KEY (tenant_id, id))`,
	// The documented indexes: nulls first ranks NULL 0, nulls last ranks a value 0.
	"CREATE INDEX document_query_rank ON document (tenant_id, (rank IS NOT NULL), rank, id)",
	"CREATE INDEX document_query_rank_last ON document (tenant_id, (rank IS NULL), rank, id)",
	"CREATE TABLE identity_projection (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL, eligible INTEGER NOT NULL, revision INTEGER NOT NULL, assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))",
];

const workspaceGrant = (subject: { type: string; id: string }, role: string) =>
	JSON.stringify([
		{
			subject,
			role,
			scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
		},
	]);

interface Fixture {
	readonly filename: string;
	readonly writer: Database;
	readonly executor: SqliteQueryExecutor;
	readonly recorder: ReturnType<typeof recordingHost>;
	readonly adapter: SqliteSharingAdapter;
	readonly store: ReturnType<typeof createSqlitePolicyStore>;
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	readonly projection: ReturnType<typeof createSqliteLocalIdentityProjection>;
	factory(overrides?: Record<string, unknown>): ReturnType<typeof createSqliteAuthorizedQueries>;
	/** Insert a source row and, unless `initialize` is false, its owner row. */
	insertDoc(tenant: string, doc: Doc, initialize?: boolean, ownerId?: string): void;
	member(
		tenant: string,
		id: string,
		subject: { type: string; id: string },
		role: string,
		expiresAt?: number | null,
	): void;
	dispose(): Promise<void>;
}

const fence = createSqlitePolicyFence();

/** Pages never use this adapter; the default refuses so a page that did would fail. */
const refusingIdentity: TenantIdentityAdapter = {
	async resolvePrincipal(): Promise<never> {
		throw new Error("external identity must not be used");
	},
	async matchesInvitationRecipient(): Promise<never> {
		throw new Error("external identity must not be used");
	},
};

async function versionedSharing(
	adapter: SqliteSharingAdapter,
	store: ReturnType<typeof createSqlitePolicyStore>,
	identity: TenantIdentityAdapter = refusingIdentity,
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
		policyStore: store,
		identity,
		invitationTokens: createHmacInvitationTokens(CURSOR_KEY),
	})) as unknown as VersionedResourceSharing<SharingResourceConfigurations>;
}

/** A WAL database with the schema, a worker executor on a recording host and the whole stack. */
async function openFixture(
	maxConnections = 4,
	applicationTables: readonly string[] = APPLICATION_TABLES,
): Promise<Fixture> {
	const directory = temporaryDirectory();
	const filename = join(directory.path, "queries.db");
	const writer = new Database(filename);
	writer.run("PRAGMA journal_mode = WAL");
	writer.run("PRAGMA foreign_keys = ON");
	writer.run("PRAGMA busy_timeout = 10000");
	for (const statement of applicationTables) writer.run(statement);
	const recorder = recordingHost();
	const executor = createBunSqliteQueryExecutorWithHost(
		{ filename, maxConnections },
		recorder.host,
	);
	await applyResourceSharingMigrations(executor, descriptor);
	await applyPolicyStoreMigrations(executor);
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: fence,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const store = createSqlitePolicyStore({ executor });
	const sharing = await versionedSharing(adapter, store);
	const now = Date.now();
	const insertDocument = writer.prepare(
		"INSERT INTO document (tenant_id, id, version, rank, big, small, title, status, archived) VALUES (?, ?, '1', ?, ?, ?, ?, ?, ?)",
	);
	const insertOwner = writer.prepare(
		`INSERT INTO ${tables.owner} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES (?, ?, ?, ?, ?, 'user', 'owner', ?)`,
	);
	const insertMember = writer.prepare(
		`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'user', 'owner', ?)`,
	);
	return {
		filename,
		writer,
		executor,
		recorder,
		adapter,
		store,
		sharing,
		projection,
		factory: (overrides = {}) =>
			createSqliteAuthorizedQueries({
				adapter,
				sharing,
				identity: projection.identity,
				queries: QUERIES,
				listingCursorKey: CURSOR_KEY,
				environmentId: "sqlite-test",
				...overrides,
			} as never),
		insertDoc(tenant, doc, initialize = true, ownerId = owner.id) {
			insertDocument.run(
				tenant,
				doc.id,
				doc.rank,
				doc.big,
				doc.small,
				doc.title,
				doc.status,
				doc.archived === null ? null : doc.archived ? 1 : 0,
			);
			if (initialize) insertOwner.run(tenant, doc.id, "user", ownerId, now, crypto.randomUUID());
		},
		member(tenant, id, subject, role, expiresAt = null) {
			insertMember.run(tenant, id, subject.type, subject.id, role, now, expiresAt);
		},
		async dispose() {
			await executor.close().catch(() => undefined);
			writer.close();
			directory.dispose();
		},
	};
}

function seedIdentities(fixture: Fixture, tenants: readonly string[]) {
	const insert = fixture.writer.prepare(
		"INSERT INTO identity_projection VALUES (?, 'user', ?, 1, 1, ?, ?, '{}', ?)",
	);
	for (const tenant of tenants) {
		insert.run(tenant, "alice", workspaceGrant(alice, "ws_reader"), JSON.stringify([design]), null);
		insert.run(tenant, "bob", workspaceGrant(bob, "regional"), "[]", null);
		insert.run(tenant, "carol", "[]", "[]", Date.now() - 1_000);
	}
}

const blankDoc = (id: string, rank: number | null = 1): Doc => ({
	id,
	rank,
	big: null,
	small: null,
	title: null,
	status: "private",
	archived: null,
});

async function collect(
	run: (cursor?: string) => Promise<QueryResult>,
): Promise<{ ids: string[]; pages: Page[] }> {
	const pages: Page[] = [];
	let cursor: string | undefined;
	for (let index = 0; index < 400; index++) {
		const current = page(await run(cursor));
		pages.push(current);
		if (current.exhausted) break;
		cursor = current.nextCursor;
	}
	return { ids: pages.flatMap((entry) => entry.items.map((item) => item.id)), pages };
}

describe("named authorized queries on SQLite", () => {
	let fixture: Fixture;
	const docs = generated();

	beforeAll(async () => {
		fixture = await openFixture();
		seedIdentities(fixture, [TENANT, "t2", "t3", "t4"]);
		const hour = 3_600_000;
		const seed = fixture.writer.transaction(() => {
			for (const [index, doc] of docs.entries()) {
				// The actor owns every resource whose ID ends in 7.
				const ownerId = doc.id.endsWith("7") ? alice.id : owner.id;
				fixture.insertDoc(TENANT, doc, true, ownerId);
				// One membership row per subject and resource: direct grants, denies and expiries.
				if (index % 11 === 0) fixture.member(TENANT, doc.id, alice, "blocked");
				else if (index % 13 === 0)
					fixture.member(TENANT, doc.id, alice, "viewer", Date.now() - hour);
				else if (index % 17 === 0)
					fixture.member(TENANT, doc.id, alice, "viewer", Date.now() + hour);
				else if (index % 5 === 0) fixture.member(TENANT, doc.id, alice, "viewer");
				// The same through the actor's team, including a team deny and an expired team deny.
				if (index % 19 === 0) fixture.member(TENANT, doc.id, design, "blocked", Date.now() - hour);
				else if (index % 23 === 0) fixture.member(TENANT, doc.id, design, "blocked");
				else if (index % 7 === 0) fixture.member(TENANT, doc.id, design, "viewer");
				// The same rows exist in another tenant with every grant, so a leak would show.
				if (index < 40) {
					fixture.insertDoc("t2", doc, true, ownerId);
					fixture.member("t2", doc.id, alice, "viewer");
				}
			}
		});
		seed();
	}, LONG);

	afterAll(async () => {
		await fixture.dispose();
	}, LONG);

	/** The canonical check per resource through the protected-write loader, in one snapshot. */
	async function oracle(subject: typeof alice, tenant = TENANT): Promise<Set<string>> {
		const bridge = getVersionedTransactionRuntime(fixture.sharing);
		const authority = getSqlitePolicyAuthority(fixture.store);
		const context = getSqliteAdapterAuthority(fixture.adapter);
		if (!authority || !context) throw new Error("fixture authority");
		return fixture.executor.transaction({ behavior: "deferred" }, async (tx) => {
			const clock = await tx.query(`SELECT ${SQLITE_CLOCK_MS} AS now_ms`);
			const at = clock.rows[0]?.now_ms as number;
			const stored = await authority.readInTransaction(tx, tenant);
			const built = bridge.buildFromStoredState({
				...stored,
				tenantId: tenant,
				evaluatedAt: new Date(at).toISOString(),
			});
			const scope = { tenantId: tenant, actor: subject };
			const resolved = await fixture.projection.identity.resolvePrincipalInTransaction({
				executor: tx,
				tenantId: tenant,
				subject,
			});
			const principal = captureResolvedPrincipal(scope, subject, resolved.principal);
			const allowed = new Set<string>();
			if (!principal) return allowed;
			const ids = await tx.query("SELECT id FROM document WHERE tenant_id = ?", [tenant]);
			for (const row of ids.rows) {
				const id = row.id as string;
				const loaded = await readAuthorizationAccessInTransaction(
					context,
					tx,
					{
						tenantId: tenant,
						resourceId: id,
						requiredEligibleSubjects: [subject],
						requestingPrincipals: requestingPrincipals(principal),
					},
					at,
				);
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

	test("construction performs no database I/O and starts no worker", () => {
		const posts = fixture.recorder.posts.length;
		const events = fixture.recorder.events.length;
		fixture.factory();
		expect(fixture.recorder.posts.length).toBe(posts);
		expect(fixture.recorder.events.length).toBe(events);
	});

	test(
		"stable-snapshot oracle: every direction and null placement, integer, string and boolean sorts",
		async () => {
			const queries = fixture.factory();
			const allowed = await oracle(alice);
			expect(allowed.size).toBeGreaterThan(20);
			expect(allowed.size).toBeLessThan(docs.length);
			const tenant = queries.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" });
			for (const definition of QUERIES) {
				for (const limit of definition.name === "byRankAscFirst" ? [1, 7, 100] : [7, 100]) {
					const { ids } = await collect((cursor) =>
						tenant.query({ name: definition.name, limit, ...(cursor ? { cursor } : {}) }),
					);
					const expected = docs
						.filter((doc) => allowed.has(doc.id))
						.sort(
							referenceOrder(
								definition.sort,
								SORT_KEYS[definition.sort.column] as (doc: Doc) => unknown,
							),
						)
						.map((doc) => doc.id);
					expect(ids).toEqual(expected);
				}
			}
		},
		LONG,
	);

	test(
		"filters narrow exactly like their typed SQL semantics, injection strings are inert, no tenant leak",
		async () => {
			const allowed = await oracle(alice);
			const tenant = fixture
				.factory()
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" });
			const utf8 = (value: string) => Buffer.from(value, "utf8");
			const cases: [unknown[], (doc: Doc) => boolean][] = [
				[[{ field: "rank", op: "gte", value: 10 }], (d) => d.rank !== null && d.rank >= 10],
				[[{ field: "rank", op: "lt", value: 3 }], (d) => d.rank !== null && d.rank < 3],
				[[{ field: "rank", op: "lte", value: 3 }], (d) => d.rank !== null && d.rank <= 3],
				[[{ field: "rank", op: "gt", value: 20 }], (d) => d.rank !== null && d.rank > 20],
				[[{ field: "rank", op: "eq", value: 4 }], (d) => d.rank === 4],
				[
					[{ field: "rank", op: "in", value: [1, 2, 22] }],
					(d) => [1, 2, 22].includes(d.rank as number),
				],
				[[{ field: "rank", op: "isNull", value: true }], (d) => d.rank === null],
				[[{ field: "rank", op: "isNull", value: false }], (d) => d.rank !== null],
				[[{ field: "small", op: "in", value: [-2, 2] }], (d) => d.small === -2 || d.small === 2],
				[[{ field: "small", op: "eq", value: 100_000 }], () => false],
				[
					[{ field: "big", op: "gt", value: 9_007_199_254_740_980 }],
					(d) => d.big !== null && d.big > 9_007_199_254_740_980,
				],
				[
					[{ field: "big", op: "eq", value: 9_007_199_254_740_991 }],
					(d) => d.big === 9_007_199_254_740_991,
				],
				[
					[{ field: "title", op: "lt", value: "a" }],
					(d) => d.title !== null && Buffer.compare(utf8(d.title), utf8("a")) < 0,
				],
				[
					[{ field: "title", op: "gte", value: "é" }],
					(d) => d.title !== null && Buffer.compare(utf8(d.title), utf8("é")) >= 0,
				],
				// U+FF5E sorts before U+1F600 in UTF-8 and code point order, after it in UTF-16 units.
				[
					[{ field: "title", op: "gt", value: "～" }],
					(d) => d.title !== null && Buffer.compare(utf8(d.title), utf8("～")) > 0,
				],
				[[{ field: "title", op: "eq", value: "a'b" }], (d) => d.title === "a'b"],
				[[{ field: "title", op: "eq", value: "" }], (d) => d.title === ""],
				[[{ field: "title", op: "eq", value: "ALPHA" }], () => false],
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
				[[{ field: "archived", op: "in", value: [true, false] }], (d) => d.archived !== null],
				[[{ field: "archived", op: "isNull", value: true }], (d) => d.archived === null],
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
						name: "byRankAscFirst",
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
				fixture
					.factory()
					.forTenant({ tenantId: "t2", actor: alice, sessionBinding: "s" })
					.query({ name: "byRankAscFirst", limit: 100, ...(cursor ? { cursor } : {}) }),
			);
			expect(other.ids.sort()).toEqual(
				docs
					.slice(0, 40)
					.map((doc) => doc.id)
					.sort(),
			);
			// The schema survived every injection string.
			expect(fixture.writer.query("SELECT count(*) AS n FROM document").get()).toEqual({
				n: docs.length + 40,
			});
		},
		LONG,
	);

	test(
		"ties are broken by ID in binary UTF-8 order, ascending whatever the direction",
		async () => {
			const tenantId = "t3";
			// One rank for every row: the order is the ID order alone, in both directions.
			const ids = ["b", "a", "B", "é", "é", "\u{1F600}", "～", "a-", "a_"];
			const seed = fixture.writer.transaction(() => {
				for (const id of ids) {
					fixture.insertDoc(tenantId, blankDoc(id, 5));
					fixture.member(tenantId, id, alice, "viewer");
				}
			});
			seed();
			try {
				const sorted = [...ids].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
				const tenant = fixture.factory().forTenant({ tenantId, actor: alice, sessionBinding: "s" });
				for (const name of ["byRankAscFirst", "byRankDescLast"]) {
					const { ids: seen } = await collect((cursor) =>
						tenant.query({ name, limit: 2, ...(cursor ? { cursor } : {}) }),
					);
					expect(seen).toEqual(sorted);
				}
			} finally {
				fixture.writer.run("DELETE FROM document WHERE tenant_id = 't3'");
			}
		},
		LONG,
	);

	test(
		"trusted context is bound into the canonical check",
		async () => {
			const queries = fixture.factory();
			const eu = await collect((cursor) =>
				queries
					.forTenant({
						tenantId: TENANT,
						actor: bob,
						context: { region: "eu" },
						sessionBinding: "s",
					})
					.query({ name: "byRankAscFirst", limit: 100, ...(cursor ? { cursor } : {}) }),
			);
			expect(eu.ids).toHaveLength(docs.length);
			const us = await collect((cursor) =>
				queries
					.forTenant({
						tenantId: TENANT,
						actor: bob,
						context: { region: "us" },
						sessionBinding: "s",
					})
					.query({ name: "byRankAscFirst", limit: 100, ...(cursor ? { cursor } : {}) }),
			);
			expect(us.ids).toEqual([]);
		},
		LONG,
	);

	test("an expired or missing identity projection is unavailable, never an empty page", async () => {
		const queries = fixture.factory();
		for (const actor of [carol, { type: "user", id: "nobody" }])
			expect(
				await queries
					.forTenant({ tenantId: TENANT, actor, sessionBinding: "s" })
					.query({ name: "byRankAscFirst" }),
			).toEqual(UNAVAILABLE);
	});

	test("a check Core cannot make is unavailable; a deny or a binding that cannot be built is skipped", async () => {
		const tenantId = "t3";
		fixture.writer
			.prepare(
				"INSERT INTO identity_projection VALUES (?, 'user', 'eve', 1, 1, ?, '[]', '{}', NULL)",
			)
			.run(tenantId, workspaceGrant({ type: "user", id: "eve" }, "ghost"));
		const seed = fixture.writer.transaction(() => {
			for (const [id, rank] of [
				["c1", 1],
				["c2", 2],
				["c3", 3],
			] as const)
				fixture.insertDoc(tenantId, blankDoc(id, rank));
			fixture.member(tenantId, "c1", alice, "viewer");
			fixture.member(tenantId, "c2", alice, "blocked");
		});
		seed();
		const queries = fixture.factory();
		try {
			expect(
				await queries
					.forTenant({ tenantId, actor: { type: "user", id: "eve" }, sessionBinding: "s" })
					.query({ name: "byRankAscFirst" }),
			).toEqual(UNAVAILABLE);
			const tenant = queries.forTenant({ tenantId, actor: alice, sessionBinding: "s" });
			// c2 is an explicit deny and c3 is not granted: both skipped.
			expect(page(await tenant.query({ name: "byRankAscFirst" })).items).toEqual([
				{ type: "document", id: "c1" },
			]);
			// A stored membership whose role the sharing definition does not map: no binding can be
			// built for c3, which is the canonical denial, so c3 is skipped and the page succeeds.
			fixture.member(tenantId, "c3", alice, "mystery");
			expect(page(await tenant.query({ name: "byRankAscFirst" })).items).toEqual([
				{ type: "document", id: "c1" },
			]);
		} finally {
			fixture.writer.run("DELETE FROM document WHERE tenant_id = 't3'");
			fixture.writer.run("DELETE FROM identity_projection WHERE tenant_id = 't3' AND id = 'eve'");
		}
	});

	test(
		"a retired custom role: its resource is omitted and the pages equal what authorize allows",
		async () => {
			const tenantId = "t7";
			const frank = { type: "user", id: "frank" };
			const ops = { type: "user", id: "ops" };
			const insertIdentity = fixture.writer.prepare(
				"INSERT INTO identity_projection VALUES (?, 'user', ?, 1, 1, '[]', '[]', '{}', NULL)",
			);
			for (const subject of [frank, owner]) insertIdentity.run(tenantId, subject.id);
			const ids = ["r1", "r2", "r3", "r4"];
			for (const [index, id] of ids.entries()) fixture.insertDoc(tenantId, blankDoc(id, index + 1));
			// frank reads r1, r2 and r4 through ordinary grants.
			for (const id of ["r1", "r2", "r4"]) fixture.member(tenantId, id, frank, "viewer");
			// The same resolved principals the transaction-local projection gives, for the public
			// operations (authorize, execute) of the same versioned instance.
			const live = await versionedSharing(fixture.adapter, fixture.store, {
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
			const queries = fixture.factory({ sharing: live });
			const walk = async () => {
				const pages: Page[] = [];
				let cursor: string | undefined;
				for (let index = 0; index < 20; index++) {
					const current = page(
						await queries
							.forTenant({ tenantId, actor: frank, sessionBinding: "s" })
							.query({ name: "byRankAscFirst", limit: 1, ...(cursor ? { cursor } : {}) }),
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
							.query({ name: "byRankAscFirst" }),
					).items.map((item) => item.id),
				).toEqual(allowed);
			} finally {
				fixture.writer.run("DELETE FROM document WHERE tenant_id = 't7'");
				fixture.writer.run("DELETE FROM identity_projection WHERE tenant_id = 't7'");
			}
		},
		LONG,
	);

	test("one page is one query lease: one worker, one token, the clock first, no DML, no commit", async () => {
		const { posts } = fixture.recorder;
		const before = posts.length;
		const result = await fixture
			.factory()
			.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
			.query({ name: "byRankAscFirst", limit: 100 });
		expect(result.ok).toBe(true);
		const page = posts.slice(before);
		expect(new Set(page.map((entry) => entry.worker)).size).toBe(1);
		expect(page[0]).toMatchObject({ op: "begin", mode: "lease" });
		const token = page[0]?.token;
		expect(typeof token).toBe("string");
		const statements = page.slice(1, -1);
		expect(statements.length).toBeGreaterThan(5);
		expect(statements.every((entry) => entry.op === "tx-query" && entry.token === token)).toBe(
			true,
		);
		// The database clock is the page's first statement, before any authority read.
		expect(statements[0]?.sql).toBe(`SELECT ${SQLITE_CLOCK_MS} AS now_ms`);
		expect(statements.filter((entry) => entry.sql?.includes(SQLITE_CLOCK_MS))).toHaveLength(1);
		for (const entry of statements)
			expect(entry.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|ATTACH)\b/i);
		expect(page.at(-1)).toMatchObject({ op: "rollback", token });
		expect(page.some((entry) => entry.op === "commit" || entry.op === "query")).toBe(false);
	});

	test("a revocation committed between candidate fetch and hydration does not change the page's snapshot", async () => {
		const tenantId = "t3";
		fixture.insertDoc(tenantId, blankDoc("snap"));
		fixture.member(tenantId, "snap", alice, "viewer");
		const tenant = fixture.factory().forTenant({ tenantId, actor: alice, sessionBinding: "s" });
		let revoked = false;
		fixture.recorder.state.beforePost = (entry) => {
			if (revoked || !entry.sql?.includes("rolebook_tenant")) return;
			revoked = true;
			// Another connection commits the revocation while the page is between its reads.
			fixture.writer.run(
				`DELETE FROM ${tables.member} WHERE tenant_id = 't3' AND resource_id = 'snap'`,
			);
		};
		try {
			const during = page(await tenant.query({ name: "byRankAscFirst" }));
			expect(revoked).toBe(true);
			expect(during.items).toEqual([{ type: "document", id: "snap" }]);
		} finally {
			delete fixture.recorder.state.beforePost;
		}
		expect(page(await tenant.query({ name: "byRankAscFirst" })).items).toEqual([]);
		fixture.writer.run("DELETE FROM document WHERE tenant_id = 't3'");
	});

	test("storage profile drift, corrupt values and missing managed state fail the page closed", async () => {
		const base = query("drift");
		const queries = fixture.factory({
			queries: [
				{
					...base,
					name: "codeAsInteger",
					filters: {
						code: { column: "code", type: "integer", operators: ["eq"], disclosable: true },
					},
				},
				{
					...base,
					name: "scoreAsInteger",
					filters: {},
					sort: { ...base.sort, column: "score", type: "integer" },
				},
				{ ...base, name: "missingColumn", sort: { ...base.sort, column: "nope", type: "integer" } },
				{
					...base,
					name: "titleAsBoolean",
					filters: {},
					sort: { ...base.sort, column: "title", type: "boolean" },
				},
				{
					...base,
					name: "statusAsInteger",
					filters: {},
					sort: { ...base.sort, column: "status", type: "integer" },
				},
				{
					...base,
					name: "generatedColumn",
					filters: {},
					sort: { ...base.sort, column: "rank_copy", type: "integer" },
				},
				base,
			],
		});
		const t4 = queries.forTenant({ tenantId: "t4", actor: alice, sessionBinding: "s" });
		for (const name of [
			"codeAsInteger",
			"scoreAsInteger",
			"missingColumn",
			"titleAsBoolean",
			"statusAsInteger",
			"generatedColumn",
		])
			expect(await t4.query({ name })).toEqual(UNAVAILABLE);
		fixture.insertDoc("t4", blankDoc("ok", 1));
		fixture.member("t4", "ok", alice, "viewer");
		try {
			expect(page(await t4.query({ name: "drift" })).items).toEqual([
				{ type: "document", id: "ok" },
			]);
			const corruptions: [string, string][] = [
				["a REAL in an INTEGER column", "UPDATE document SET rank = 1.5 WHERE tenant_id = 't4'"],
				["TEXT in an INTEGER column", "UPDATE document SET rank = 'abc' WHERE tenant_id = 't4'"],
				[
					"an integer outside the safe range",
					"UPDATE document SET big = 9007199254740993 WHERE tenant_id = 't4'",
				],
				["a boolean other than 0 or 1", "UPDATE document SET archived = 2 WHERE tenant_id = 't4'"],
				["a REAL boolean", "UPDATE document SET archived = 1.0 + 0.5 WHERE tenant_id = 't4'"],
				["a BLOB in a TEXT column", "UPDATE document SET title = X'00ff' WHERE tenant_id = 't4'"],
				[
					"a control character",
					"UPDATE document SET title = 'a' || char(1) WHERE tenant_id = 't4'",
				],
			];
			for (const [label, corrupt] of corruptions) {
				fixture.writer.run(corrupt);
				const result = await t4.query({ name: "drift" });
				expect({ label, result }).toEqual({ label, result: UNAVAILABLE });
				fixture.writer.run(
					`UPDATE document SET rank = 1, big = NULL, archived = NULL, title = NULL WHERE tenant_id = 't4'`,
				);
				expect(page(await t4.query({ name: "drift" })).items).toHaveLength(1);
			}
			// A source row whose managed sharing state is missing (never initialized).
			fixture.insertDoc("t4", blankDoc("orphan", 2), false);
			expect(await t4.query({ name: "drift" })).toEqual(UNAVAILABLE);
		} finally {
			fixture.writer.run("DELETE FROM document WHERE tenant_id = 't4'");
		}
	});

	test(
		"grants, revocations, policy and custom-role changes between pages",
		async () => {
			const tenantId = "t3";
			const seed = fixture.writer.transaction(() => {
				for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
					fixture.insertDoc(tenantId, blankDoc(id, Number(id.slice(1))));
					if (id !== "p5") fixture.member(tenantId, id, alice, "viewer");
				}
			});
			seed();
			const ops = { type: "user", id: "ops" };
			const queries = fixture.factory();
			const tenant = queries.forTenant({ tenantId, actor: alice, sessionBinding: "s" });
			try {
				const first = page(await tenant.query({ name: "byRankAscFirst", limit: 1 }));
				expect(first.items).toEqual([{ type: "document", id: "p1" }]);
				// Revoke p2 and expire p3's grant at the database clock; ordinary changes never restart.
				fixture.writer.run(
					`DELETE FROM ${tables.member} WHERE tenant_id = 't3' AND resource_id = 'p2'`,
				);
				fixture.writer
					.prepare(
						`UPDATE ${tables.member} SET expires_at = ? WHERE tenant_id = 't3' AND resource_id = 'p3'`,
					)
					.run(Date.now() - 1);
				const second = page(
					await tenant.query({
						name: "byRankAscFirst",
						limit: 1,
						cursor: first.nextCursor as string,
					}),
				);
				expect(second.items).toEqual([{ type: "document", id: "p4" }]);
				// A grant after the cursor's position is seen by the next page.
				fixture.member(tenantId, "p5", alice, "viewer");
				const third = page(
					await tenant.query({
						name: "byRankAscFirst",
						limit: 1,
						cursor: second.nextCursor as string,
					}),
				);
				expect(third.items).toEqual([{ type: "document", id: "p5" }]);

				// A tenant custom role changes the effective policy: outstanding cursors restart.
				const outstanding = page(await tenant.query({ name: "byRankAscFirst", limit: 1 }));
				const defined = await fixture.sharing.customRoles.define({
					tenantId,
					resourceType: "document",
					name: "custom:reader",
					template: "viewer",
					rules: [{ effect: "allow", permission: "document:read" }],
					expectedRevision: "0",
					actor: ops,
				});
				expect(defined.ok).toBe(true);
				expect(
					await tenant.query({
						name: "byRankAscFirst",
						limit: 1,
						cursor: outstanding.nextCursor as string,
					}),
				).toEqual({ ok: false, code: "CURSOR_STALE_RESTART" });
				// A membership granting the custom role is honoured by a fresh traversal.
				fixture.member(tenantId, "p2", alice, "custom:reader");
				expect(
					page(await tenant.query({ name: "byRankAscFirst" })).items.map((item) => item.id),
				).toEqual(["p1", "p2", "p4", "p5"]);
				const afterRole = page(await tenant.query({ name: "byRankAscFirst", limit: 1 }));

				// A published policy change restarts outstanding cursors.
				const changed = definePolicy({
					...policy,
					version: "2",
					roles: { ...policy.roles, viewer: { scope: "document", rules: [] } },
				} as never);
				const saved = await fixture.sharing.policies.saveDraft({ policy: changed, actor: ops });
				if (!saved.ok) throw new Error("draft");
				const published = await fixture.sharing.policies.publish({
					digest: saved.digest,
					expectedGeneration: fixture.sharing.current().generation,
					actor: ops,
				});
				expect(published.ok).toBe(true);
				try {
					expect(
						await tenant.query({
							name: "byRankAscFirst",
							limit: 1,
							cursor: afterRole.nextCursor as string,
						}),
					).toEqual({ ok: false, code: "CURSOR_STALE_RESTART" });
				} finally {
					const restored = await fixture.sharing.policies.saveDraft({ policy, actor: ops });
					await fixture.sharing.policies.publish({
						digest: restored.ok ? restored.digest : "",
						expectedGeneration: fixture.sharing.current().generation,
						actor: ops,
					});
				}
				// Republishing generation 1's content: the cursor is valid again.
				expect(
					(
						await tenant.query({
							name: "byRankAscFirst",
							limit: 1,
							cursor: afterRole.nextCursor as string,
						})
					).ok,
				).toBe(true);
			} finally {
				const listed = await fixture.sharing.customRoles.list({ tenantId });
				if (listed.ok && listed.roles.length > 0)
					await fixture.sharing.customRoles.remove({
						tenantId,
						resourceType: "document",
						name: "custom:reader",
						expectedRevision: listed.revision,
						actor: ops,
					});
				fixture.writer.run("DELETE FROM document WHERE tenant_id = 't3'");
			}
		},
		LONG,
	);

	test("expiry is judged at the page's own instant, exactly at the threshold", async () => {
		const projection = fixture.projection;
		const expiry = Date.parse("2030-01-01T00:00:00.000Z");
		fixture.writer
			.prepare(
				"INSERT INTO identity_projection VALUES ('t9', 'user', 'dave', 1, 1, '[]', '[]', '{}', ?)",
			)
			.run(expiry);
		const dave = { type: "user", id: "dave" };
		const iso = (at: number) => new Date(at).toISOString();
		const outcome = await runSqliteQueryLease(
			fixture.executor,
			{ remainingMs: 2000 },
			async (tx) => {
				const at = async (evaluatedAt: string) =>
					(
						await projection.identity.resolveQueryPrincipalInTransaction({
							executor: tx,
							tenantId: "t9",
							subject: dave,
							evaluatedAt,
						})
					).principal.eligible;
				const before = await at(iso(expiry - 1));
				const exactly = await at(iso(expiry));
				// The existing method still uses the database clock (now, before 2030).
				const existing = await projection.identity.resolvePrincipalInTransaction({
					executor: tx,
					tenantId: "t9",
					subject: dave,
				});
				const resolved = await projection.identity.resolveQueryPrincipalInTransaction({
					executor: tx,
					tenantId: "t9",
					subject: dave,
					evaluatedAt: "2029-01-01T00:00:00.000Z",
				});
				const missing = await projection.identity.resolveQueryPrincipalInTransaction({
					executor: tx,
					tenantId: "t9",
					subject: { type: "user", id: "nobody" },
					evaluatedAt: "2029-01-01T00:00:00.000Z",
				});
				return { before, exactly, existing, resolved, missing };
			},
		);
		expect(outcome.before).toBe(true);
		expect(outcome.exactly).toBe(false);
		expect(outcome.existing.principal.eligible).toBe(true);
		expect(outcome.existing.expiryDependencies).toEqual([expiry]);
		expect(outcome.resolved.authority).toBe("complete-local-projection");
		expect(outcome.resolved.expiryDependencies).toEqual(["2030-01-01T00:00:00.000Z"]);
		expect(outcome.resolved.revisions).toHaveLength(1);
		expect(outcome.missing).toMatchObject({
			principal: { eligible: false },
			expiryDependencies: [],
			revisions: [],
		});
		for (const evaluatedAt of ["2029-01-01", "2029-01-01T00:00:00Z", 1, undefined]) {
			const error = await rejectionOf(
				runSqliteQueryLease(fixture.executor, { remainingMs: 2000 }, (tx) =>
					projection.identity.resolveQueryPrincipalInTransaction({
						executor: tx,
						tenantId: "t9",
						subject: dave,
						evaluatedAt: evaluatedAt as string,
					}),
				),
			);
			expect(error.name).toBe("ConsistencyUnavailableError");
		}

		// Memberships: live strictly before their expiry, at the page's instant.
		const context = getSqliteAdapterAuthority(fixture.adapter);
		if (!context) throw new Error("context");
		fixture.insertDoc("t9", blankDoc("e1"));
		fixture.member("t9", "e1", alice, "viewer", expiry);
		try {
			const memberships = await runSqliteQueryLease(
				fixture.executor,
				{ remainingMs: 2000 },
				async (tx) => {
					const read = async (at: number) =>
						(
							await readQueryAccessBatchInTransaction(context, tx, {
								tenantId: "t9",
								resourceIds: ["e1"],
								principals: [alice],
								evaluatedAt: iso(at),
							})
						)[0]?.memberships;
					return [await read(expiry - 1), await read(expiry)];
				},
			);
			expect(memberships[0]).toHaveLength(1);
			expect(memberships[0]?.[0]).not.toHaveProperty("expiresAt");
			expect(memberships[1]).toEqual([]);
		} finally {
			fixture.writer.run("DELETE FROM document WHERE tenant_id = 't9'");
		}

		// Resolver expiry dependencies: one equal to the page's instant makes the page unavailable.
		const offsets: [number, boolean][] = [
			[0, false],
			[-1, false],
			[1, true],
		];
		for (const [offset, served] of offsets) {
			const identity = {
				async resolveQueryPrincipalInTransaction(
					input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
				) {
					const resolved = await projection.identity.resolveQueryPrincipalInTransaction(input);
					return {
						...resolved,
						expiryDependencies: [iso(Date.parse(input.evaluatedAt) + offset)],
					};
				},
			};
			const result = await fixture
				.factory({ identity })
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
				.query({ name: "byRankAscFirst", limit: 1 });
			expect(result.ok).toBe(served);
		}
		// A dependency that is not an exact instant is unavailable, never ignored.
		const malformed = {
			async resolveQueryPrincipalInTransaction(
				input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
			) {
				return {
					...(await projection.identity.resolveQueryPrincipalInTransaction(input)),
					expiryDependencies: ["2999-01-01"],
				};
			},
		};
		expect(
			await fixture
				.factory({ identity: malformed })
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
				.query({ name: "byRankAscFirst", limit: 1 }),
		).toEqual(UNAVAILABLE);
	});

	test("strict hydration refuses requests and rows outside its contract", async () => {
		const context = getSqliteAdapterAuthority(fixture.adapter);
		if (!context) throw new Error("context");
		const valid = {
			tenantId: TENANT,
			resourceIds: [docs[1]?.id as string],
			principals: [alice],
			evaluatedAt: "2026-01-01T00:00:00.000Z",
		};
		const invalid: Record<string, unknown>[] = [
			{ tenantId: "" },
			{ resourceIds: [] },
			{ resourceIds: Array.from({ length: 201 }, (_, index) => `x${index}`) },
			{ resourceIds: ["x", "x"] },
			// An existing ID twice: never two snapshots of one resource.
			{ resourceIds: [docs[1]?.id, docs[1]?.id] },
			{ resourceIds: [""] },
			{ resourceIds: "x" },
			{ principals: [] },
			{ principals: "alice" },
			{ evaluatedAt: "2026-01-01" },
			{ evaluatedAt: 0 },
			// A requested ID with no resource row, or a row without its owner, is never dropped.
			{ resourceIds: ["missing"] },
		];
		for (const overrides of invalid) {
			const error = await rejectionOf(
				runSqliteQueryLease(fixture.executor, { remainingMs: 2000 }, (tx) =>
					readQueryAccessBatchInTransaction(context, tx, { ...valid, ...overrides } as never),
				),
			);
			expect(error.name).toBe("ConsistencyUnavailableError");
		}
		const snapshots = await runSqliteQueryLease(fixture.executor, { remainingMs: 2000 }, (tx) =>
			readQueryAccessBatchInTransaction(context, tx, valid),
		);
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]?.resourceId).toBe(valid.resourceIds[0]);
		// Rows the SQL returns are checked again, starting from the real rows of each statement: a
		// row for another tenant or resource, a duplicate, and an undecodable row each fail the read.
		type Rows = Record<string, unknown>[];
		const forged = (rows: (sql: string, real: Rows) => Rows | undefined) =>
			runSqliteQueryLease(fixture.executor, { remainingMs: 2000 }, (tx) =>
				readQueryAccessBatchInTransaction(
					context,
					{
						async query(sql: string, values?: readonly unknown[]) {
							const real = await tx.query(sql, values as never);
							const replaced = rows(sql, real.rows as Rows);
							return replaced ? { rows: replaced, rowCount: replaced.length } : real;
						},
						transaction: tx.transaction,
					} as ParameterizedSqliteExecutor,
					valid,
				),
			);
		// The unforged pass-through reads the same snapshot as the direct call.
		expect(await forged(() => undefined)).toEqual(snapshots);
		const member = {
			tenant_id: TENANT,
			resource_id: valid.resourceIds[0],
			subject_type: "user",
			subject_id: "alice",
			role: "viewer",
			created_at: 1,
			created_by_type: "user",
			created_by_id: "owner",
			expires_at: null,
			rolebook_expiry_type: "null",
		};
		const resourceRows = (sql: string) => sql.includes(context.resourceTable);
		const ownerRows = (sql: string) => sql.includes(tables.owner);
		const memberRows = (sql: string) => sql.includes(tables.member);
		const forgeries: ((sql: string, real: Rows) => Rows | undefined)[] = [
			(sql, real) =>
				resourceRows(sql) ? real.map((row) => ({ ...row, tenant_id: "t2" })) : undefined,
			(sql, real) => (resourceRows(sql) ? real.map((row) => ({ ...row, id: "other" })) : undefined),
			(sql, real) => (resourceRows(sql) ? [...real, ...real] : undefined),
			(sql) => (resourceRows(sql) ? [] : undefined),
			(sql, real) => (ownerRows(sql) ? [...real, ...real] : undefined),
			(sql, real) =>
				ownerRows(sql) ? real.map((row) => ({ ...row, tenant_id: "t2" })) : undefined,
			(sql, real) =>
				ownerRows(sql) ? real.map((row) => ({ ...row, resource_id: "other" })) : undefined,
			(sql, real) =>
				ownerRows(sql) ? real.map((row) => ({ ...row, subject_type: null })) : undefined,
			(sql) => (ownerRows(sql) ? [] : undefined),
			(sql) => (memberRows(sql) ? [{ ...member, tenant_id: "t2" }] : undefined),
			(sql) => (memberRows(sql) ? [{ ...member, resource_id: "other" }] : undefined),
			(sql) => (memberRows(sql) ? [{ ...member, role: null }] : undefined),
			(sql) =>
				memberRows(sql)
					? [{ ...member, expires_at: 1.5, rolebook_expiry_type: "real" }]
					: undefined,
			(sql) =>
				memberRows(sql)
					? [{ ...member, expires_at: 5, rolebook_expiry_type: "integer" }]
					: undefined,
			(sql) =>
				memberRows(sql) ? [{ ...member, expires_at: 7, rolebook_expiry_type: "null" }] : undefined,
		];
		for (const forgery of forgeries) {
			const error = await rejectionOf(forged(forgery));
			expect(error.name).toBe("ConsistencyUnavailableError");
		}
		// A live INTEGER expiry passes and is removed from the evaluation snapshot.
		const live = await forged((sql) =>
			memberRows(sql)
				? [
						{
							...member,
							expires_at: Date.parse("2027-01-01T00:00:00.000Z"),
							rolebook_expiry_type: "integer",
						},
					]
				: undefined,
		);
		expect(live[0]?.memberships).toHaveLength(1);
		expect(live[0]?.memberships[0]).not.toHaveProperty("expiresAt");
	});

	test("tampered, foreign and incompatible cursors", async () => {
		const queries = fixture.factory();
		const tenant = queries.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" });
		const first = page(await tenant.query({ name: "byRankAscFirst", limit: 3 }));
		const cursor = first.nextCursor as string;
		expect(cursor.length).toBe(10_980);
		const flipped = `${cursor.slice(0, 100)}${cursor[100] === "A" ? "B" : "A"}${cursor.slice(101)}`;
		const { posts } = fixture.recorder;
		const before = posts.length;
		expect(await tenant.query({ name: "byRankAscFirst", cursor: flipped })).toEqual({
			ok: false,
			code: "INVALID_CURSOR",
		});
		expect(
			await queries
				.forTenant({ tenantId: TENANT, actor: bob, sessionBinding: "s" })
				.query({ name: "byRankAscFirst", cursor }),
		).toEqual({ ok: false, code: "INVALID_CURSOR" });
		expect(
			await fixture
				.factory({ environmentId: "other-env" })
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
				.query({ name: "byRankAscFirst", cursor }),
		).toEqual({ ok: false, code: "INVALID_CURSOR" });
		// A bad cursor never reaches the database.
		expect(posts.length).toBe(before);
		expect(
			await tenant.query({
				name: "byRankAscFirst",
				cursor,
				filters: [{ field: "rank", op: "gt", value: 1 }],
			}),
		).toEqual({ ok: false, code: "CURSOR_STALE_RESTART" });
		expect(
			await queries
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "other" })
				.query({ name: "byRankAscFirst", cursor }),
		).toEqual({ ok: false, code: "CURSOR_STALE_RESTART" });
		expect(await tenant.query({ name: "byTitleAscFirst", cursor })).toEqual({
			ok: false,
			code: "CURSOR_STALE_RESTART",
		});
		// The limit is not bound; the same cursor resumes with another one.
		expect(
			page(await tenant.query({ name: "byRankAscFirst", cursor, limit: 50 })).items.length,
		).toBe(50);
	});

	test(
		"the candidate cap: an empty budget-limited page resumes, positions advance by processed rows",
		async () => {
			const tenantId = "t5";
			fixture.writer
				.prepare(
					"INSERT INTO identity_projection VALUES (?, 'user', 'alice', 1, 1, '[]', '[]', '{}', NULL)",
				)
				.run(tenantId);
			const seed = fixture.writer.transaction(() => {
				for (let index = 0; index < 2_150; index++)
					fixture.insertDoc(tenantId, blankDoc(`n${String(index).padStart(5, "0")}`, 1));
				for (const id of ["n02100", "n02149"]) fixture.member(tenantId, id, alice, "viewer");
			});
			seed();
			try {
				const tenant = fixture.factory().forTenant({ tenantId, actor: alice, sessionBinding: "s" });
				const first = page(await tenant.query({ name: "byRankAscFirst", limit: 10 }));
				expect(first).toMatchObject({ items: [], exhausted: false, completion: "budget_limited" });
				expect(typeof first.nextCursor).toBe("string");
				const second = page(
					await tenant.query({
						name: "byRankAscFirst",
						limit: 1,
						cursor: first.nextCursor as string,
					}),
				);
				// The result limit stops the page right after n02100; n02149 stays reachable.
				expect(second).toMatchObject({
					items: [{ type: "document", id: "n02100" }],
					exhausted: false,
					completion: "complete",
				});
				const third = page(
					await tenant.query({
						name: "byRankAscFirst",
						limit: 10,
						cursor: second.nextCursor as string,
					}),
				);
				expect(third).toMatchObject({
					items: [{ type: "document", id: "n02149" }],
					exhausted: true,
					completion: "complete",
				});
				expect(third.nextCursor).toBeUndefined();
			} finally {
				fixture.writer.run("DELETE FROM document WHERE tenant_id = 't5'");
			}
		},
		LONG,
	);

	test("the documented indexes serve the keyset statement without a sort step", async () => {
		const plan = async (definition: QueryDefinition) => {
			const statement = candidateStatement({
				tenantId: TENANT,
				query: {
					definition,
					queryDigest: "0".repeat(64),
					filterColumns: Object.values(definition.filters).map(({ column, type }) => ({
						column,
						type,
					})),
				} as never,
				predicates: [],
				after: { null: false, value: 3, id: "doc-1" },
				limit: 200,
			});
			fixture.writer.run("ANALYZE");
			const rows = fixture.writer
				.query(`EXPLAIN QUERY PLAN ${statement.sql}`)
				.all(...(statement.values as never[])) as { detail: string }[];
			return rows.map((row) => row.detail).join("\n");
		};
		const ascFirst = await plan(
			QUERIES.find((entry) => entry.name === "byRankAscFirst") as QueryDefinition,
		);
		expect(ascFirst).toContain("document_query_rank ");
		expect(ascFirst).not.toContain("TEMP B-TREE");
		const ascLast = await plan(
			QUERIES.find((entry) => entry.name === "byRankAscLast") as QueryDefinition,
		);
		expect(ascLast).toContain("document_query_rank_last");
		expect(ascLast).not.toContain("TEMP B-TREE");
	});

	test("decoding accepts exactly the storage profile", () => {
		expect(decodeStoredValue("integer", 5, "integer")).toBe(5);
		expect(decodeStoredValue("integer", 5n, "integer")).toBe(5);
		expect(decodeStoredValue("integer", -9_007_199_254_740_991n, "integer")).toBe(
			-9_007_199_254_740_991,
		);
		expect(decodeStoredValue("boolean", 1n, "integer")).toBe(true);
		expect(decodeStoredValue("boolean", 0, "integer")).toBe(false);
		expect(decodeStoredValue("string", "x", "text")).toBe("x");
		for (const type of ["integer", "string", "boolean"] as const)
			expect(decodeStoredValue(type, null, "null")).toBeNull();
		const refused: [Parameters<typeof decodeStoredValue>[0], unknown, unknown][] = [
			["integer", 9_007_199_254_740_992, "integer"],
			["integer", 9_007_199_254_740_992n, "integer"],
			["integer", -9_007_199_254_740_992n, "integer"],
			["integer", 1.5, "real"],
			["integer", 1, "real"],
			["integer", "1", "text"],
			["integer", 1, "text"],
			["integer", 0, "null"],
			["boolean", 2, "integer"],
			["boolean", -1, "integer"],
			["boolean", true, "integer"],
			["boolean", 1, "real"],
			["string", 1, "integer"],
			["string", "x", "blob"],
			["string", new Uint8Array([1]), "blob"],
			["string", "x", undefined],
		];
		for (const [type, value, storage] of refused)
			expect(() => decodeStoredValue(type, value, storage)).toThrow();
	});

	test("close never closes the executor and is idempotent", async () => {
		const queries = fixture.factory();
		await queries.close();
		await queries.close();
		expect(
			await queries
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
				.query({ name: "byRankAscFirst" }),
		).toEqual(UNAVAILABLE);
		expect((await fixture.executor.query("SELECT 1 AS one")).rows[0]?.one).toBe(1);
	});

	test("a page with less than 1 ms left is unavailable without asking for a lease", async () => {
		let calls = 0;
		const timing: NamedQueryTiming = {
			// The page starts at 0 and every later reading is 0.4 ms before its deadline.
			now: () => (calls++ === 0 ? 0 : 1_999.6),
			schedule: (milliseconds, callback) => {
				const timer = setTimeout(callback, milliseconds);
				return () => clearTimeout(timer);
			},
		};
		const queries = createSqliteAuthorizedQueriesWithTiming(
			{
				adapter: fixture.adapter,
				sharing: fixture.sharing,
				identity: fixture.projection.identity,
				queries: QUERIES,
				listingCursorKey: CURSOR_KEY,
				environmentId: "sqlite-test",
			},
			timing,
		);
		const before = fixture.recorder.posts.length;
		expect(
			await queries
				.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
				.query({ name: "byRankAscFirst" }),
		).toEqual(UNAVAILABLE);
		expect(fixture.recorder.posts.length).toBe(before);
	});

	test(
		"a page's runtime is the stored effective policy (the inspection comparison is cross-driver)",
		async () => {
			const bridge = getVersionedTransactionRuntime(fixture.sharing);
			const authority = getSqlitePolicyAuthority(fixture.store);
			if (!authority) throw new Error("authority");
			const stored = await runSqliteQueryLease(fixture.executor, { remainingMs: 2000 }, (tx) =>
				authority.readInTransaction(tx, TENANT),
			);
			const built = bridge.buildFromStoredState({
				...stored,
				tenantId: TENANT,
				evaluatedAt: new Date().toISOString(),
			});
			expect(computeEffectivePolicyDigest(built.runtime.access.policy)).toBe(
				computeEffectivePolicyDigest(policy),
			);
		},
		LONG,
	);

	describe("construction refuses missing or mismatched capabilities", () => {
		test(
			"each invalid capability and each other executor kind throws QueryConfigurationError",
			async () => {
				const projection = fixture.projection;
				const adapterOn = (executor: ParameterizedSqliteExecutor, fencePolicy = fence) =>
					createSqliteSharingAdapter({
						executor,
						resource: descriptor,
						fencePolicy,
						lockEligibleSubjects: projection.lockEligibleSubjects,
					});
				const stackOn = async (executor: ParameterizedSqliteExecutor) => {
					const adapter = adapterOn(executor);
					return {
						adapter,
						sharing: await versionedSharing(adapter, createSqlitePolicyStore({ executor })),
					};
				};
				// The synchronous Bun executor, libSQL and an arbitrary executor on the same file.
				const synchronousExecutor = createBunSqliteExecutor(fixture.filename);
				const libsqlExecutor = createLibsqlExecutor(() =>
					createClient({ url: `file:${fixture.filename}` }),
				);
				const other = createBunSqliteQueryExecutor({
					filename: fixture.filename,
					maxConnections: 1,
				});
				try {
					const synchronous = await stackOn(synchronousExecutor);
					const libsql = await stackOn(libsqlExecutor);
					const arbitrary = await stackOn({
						query: fixture.executor.query,
						transaction: fixture.executor.transaction,
					});
					const lookAlike = await stackOn(Object.freeze({ ...fixture.executor }));
					const sharingOtherStore = await versionedSharing(
						fixture.adapter,
						createSqlitePolicyStore({ executor: other }),
					);
					const sharingMemoryStore = await versionedSharing(
						fixture.adapter,
						createMemoryPolicyStore() as never,
					);
					const unfenced = createSqliteSharingAdapter({
						executor: fixture.executor,
						resource: descriptor,
						lockEligibleSubjects: projection.lockEligibleSubjects,
					});
					const otherPrefix = adapterOn(
						fixture.executor,
						createSqlitePolicyFence({ tablePrefix: "other" }),
					);
					// Paired with a sharing instance built on it, so only the fence check refuses it. (A
					// versioned sharing instance cannot be built on an unfenced adapter at all.)
					const otherPrefixSharing = await versionedSharing(
						otherPrefix,
						createSqlitePolicyStore({ executor: fixture.executor }),
					);

					const invalid: Record<string, unknown>[] = [
						{ adapter: {} },
						{ adapter: null },
						synchronous,
						libsql,
						arbitrary,
						lookAlike,
						{ adapter: unfenced },
						{ adapter: otherPrefix },
						{ adapter: otherPrefix, sharing: otherPrefixSharing },
						{ sharing: {} },
						{ sharing: sharingOtherStore },
						{ sharing: sharingMemoryStore },
						{ identity: {} },
						{ identity: null },
						{
							identity: {
								resolvePrincipalInTransaction: projection.identity.resolvePrincipalInTransaction,
							},
						},
						{ listingCursorKey: undefined },
						{ environmentId: "env.prod" },
						{ queries: [] },
						{ queries: [{ ...QUERIES[0], table: "other_table" }] },
						{ queries: [{ ...QUERIES[0], tenantColumn: "status" }] },
						{ queries: [{ ...QUERIES[0], idColumn: "code" }] },
						{ queries: [{ ...QUERIES[0], resourceType: "workspace" }] },
						{ queries: [{ ...QUERIES[0], table: "main.document" }] },
						{ queries: [{ ...QUERIES[0], sort: { ...QUERIES[0]?.sort, disclosable: false } }] },
						{ extra: true },
					];
					for (const overrides of invalid)
						expect(() => fixture.factory(overrides)).toThrow(QueryConfigurationError);
					expect(() => createSqliteAuthorizedQueries(undefined as never)).toThrow(
						QueryConfigurationError,
					);
					expect(() => createSqliteAuthorizedQueries([] as never)).toThrow(QueryConfigurationError);
					expect(() =>
						createSqliteAuthorizedQueries(
							Object.assign(Object.create({ inherited: true }), {
								adapter: fixture.adapter,
							}) as never,
						),
					).toThrow(QueryConfigurationError);
					const complete = {
						adapter: fixture.adapter,
						sharing: fixture.sharing,
						identity: projection.identity,
						queries: QUERIES,
						listingCursorKey: CURSOR_KEY,
						environmentId: "sqlite-test",
					};
					const { listingCursorKey: _key, ...missing } = complete;
					expect(() => createSqliteAuthorizedQueries(missing as never)).toThrow(
						QueryConfigurationError,
					);
					const getter = { ...complete };
					Object.defineProperty(getter, "queries", { get: () => QUERIES, enumerable: true });
					expect(() => createSqliteAuthorizedQueries(getter as never)).toThrow(
						QueryConfigurationError,
					);
					// The same valid options construct.
					expect(() => createSqliteAuthorizedQueries(complete as never)).not.toThrow();
					let caught: unknown;
					try {
						fixture.factory({ adapter: {} });
					} catch (error) {
						caught = error;
					}
					expect(caught).toMatchObject({
						name: "QueryConfigurationError",
						code: "QUERY_CONFIGURATION_INVALID",
						message: "Invalid authorized query configuration",
					});
					expect((caught as Error).cause).toBeUndefined();
					// The old executors keep their own APIs.
					expect(
						(await synchronous.adapter.readAccess({
							tenantId: TENANT,
							resourceId: "missing",
							requiredEligibleSubjects: [alice],
						})) ?? null,
					).toBeNull();
				} finally {
					await other.close();
					await libsqlExecutor.close();
					await synchronousExecutor.close();
				}
			},
			LONG,
		);
	});
});

/** A gate a trusted test resolver waits on inside the page transaction. */
function gate() {
	let open!: () => void;
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

/** A statement that keeps its worker busy for a while (about 0.5 s on a developer machine). */
const BUSY_STATEMENT =
	"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3000000) SELECT count(*) AS n FROM c";
/** A statement that runs for several seconds, far beyond the 1000 ms close bound. */
const SLOW_STATEMENT =
	"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 40000000) SELECT count(*) AS n FROM c";

test(
	"tenant and ID columns must be declared NOT NULL (the adapter's migrations already require TEXT)",
	async () => {
		const variants = [
			"CREATE TABLE document (tenant_id TEXT NOT NULL, id TEXT, version TEXT NOT NULL, rank INTEGER, big INTEGER, small INTEGER, title TEXT, status TEXT, archived INTEGER, PRIMARY KEY (tenant_id, id))",
			"CREATE TABLE document (tenant_id TEXT, id TEXT NOT NULL, version TEXT NOT NULL, rank INTEGER, big INTEGER, small INTEGER, title TEXT, status TEXT, archived INTEGER, PRIMARY KEY (tenant_id, id))",
		];
		for (const table of variants) {
			const fixture = await openFixture(1, [table, ...APPLICATION_TABLES.slice(3)]);
			try {
				seedIdentities(fixture, [TENANT]);
				fixture.insertDoc(TENANT, blankDoc("d1"));
				fixture.member(TENANT, "d1", alice, "viewer");
				expect(
					await fixture
						.factory({ queries: [query("plain")] })
						.forTenant({ tenantId: TENANT, actor: alice, sessionBinding: "s" })
						.query({ name: "plain" }),
				).toEqual(UNAVAILABLE);
			} finally {
				await fixture.dispose();
			}
		}
	},
	LONG,
);

describe("named-query pages, workers, deadlines and close", () => {
	let fixture: Fixture;
	beforeAll(async () => {
		fixture = await openFixture(2);
		seedIdentities(fixture, [TENANT]);
		fixture.insertDoc(TENANT, blankDoc("d1"));
		fixture.member(TENANT, "d1", alice, "viewer");
	}, LONG);
	afterAll(async () => {
		await fixture.dispose();
	}, LONG);

	const binding = { tenantId: TENANT, actor: alice, sessionBinding: "s" };

	/** A resolver that runs `statement` in the page transaction until the transaction refuses it. */
	const blocking = (statement = BUSY_STATEMENT) => ({
		started: false,
		async resolveQueryPrincipalInTransaction(
			input: Parameters<Fixture["projection"]["identity"]["resolveQueryPrincipalInTransaction"]>[0],
		): Promise<never> {
			this.started = true;
			for (;;) await input.executor.query(statement);
		},
	});

	test(
		"a statement that outlives the deadline: unavailable, the worker terminated, a replacement later",
		async () => {
			const { events } = fixture.recorder;
			// Warm one worker so the page starts at once.
			await fixture.executor.query("SELECT 1");
			const spawned = events.filter((event) => event === "spawn").length;
			const terminated = events.filter((event) => event === "terminate").length;
			const identity = blocking();
			const queries = fixture.factory({ identity });
			const started = performance.now();
			const result = await queries.forTenant(binding).query({ name: "byRankAscFirst" });
			const elapsed = performance.now() - started;
			expect(result).toEqual(UNAVAILABLE);
			expect(identity.started).toBe(true);
			// The deadline is 2000 ms; the bound here is generous for a slow runner.
			expect(elapsed).toBeGreaterThanOrEqual(1_900);
			expect(elapsed).toBeLessThan(15_000);
			await eventually(() => events.filter((event) => event === "terminate").length > terminated);
			await eventually(() => events.filter((event) => event === "exit").length >= terminated + 1);
			// The killed worker's slot is free again; a later page starts a replacement lazily.
			const served = await fixture.factory().forTenant(binding).query({ name: "byRankAscFirst" });
			expect(page(served).items).toEqual([{ type: "document", id: "d1" }]);
			expect(events.filter((event) => event === "spawn").length).toBeGreaterThan(spawned);
		},
		LONG,
	);

	test(
		"capacity: pages never queue for a worker; a full executor answers QUERY_UNAVAILABLE at once",
		async () => {
			const held = gate();
			let inside = 0;
			const identity = {
				async resolveQueryPrincipalInTransaction(
					input: Parameters<
						Fixture["projection"]["identity"]["resolveQueryPrincipalInTransaction"]
					>[0],
				) {
					inside += 1;
					await held.promise;
					return fixture.projection.identity.resolveQueryPrincipalInTransaction(input);
				},
			};
			const queries = fixture.factory({ identity });
			const tenant = queries.forTenant(binding);
			const { posts, events } = fixture.recorder;
			const begins = () => posts.filter((entry) => entry.op === "begin").length;
			const before = begins();
			const running = [
				tenant.query({ name: "byRankAscFirst" }),
				tenant.query({ name: "byRankAscFirst" }),
			];
			await eventually(() => inside === 2);
			expect(begins()).toBe(before + 2);
			const spawned = events.filter((event) => event === "spawn").length;
			// Both connections are leased: a third page is refused, answered while both are still held.
			const refused = await fixture.factory().forTenant(binding).query({ name: "byRankAscFirst" });
			expect(refused).toEqual(UNAVAILABLE);
			expect(inside).toBe(2);
			held.open();
			const results = [];
			for (const pending of running) results.push(await pending);
			for (const result of results)
				expect(page(result).items).toEqual([{ type: "document", id: "d1" }]);
			// The refused page never began later: it was not queued for a freed connection.
			await nextTurn(50);
			expect(begins()).toBe(before + 2);
			expect(events.filter((event) => event === "spawn").length).toBe(spawned);
			expect(
				page(await fixture.factory().forTenant(binding).query({ name: "byRankAscFirst" })).items,
			).toEqual([{ type: "document", id: "d1" }]);
			expect(begins()).toBe(before + 3);
		},
		LONG,
	);

	test(
		"close drains its own pages: one that settles within the bound resolves it; the executor stays open",
		async () => {
			const held = gate();
			let inside = false;
			const identity = {
				async resolveQueryPrincipalInTransaction(
					input: Parameters<
						Fixture["projection"]["identity"]["resolveQueryPrincipalInTransaction"]
					>[0],
				) {
					inside = true;
					await held.promise;
					return fixture.projection.identity.resolveQueryPrincipalInTransaction(input);
				},
			};
			const queries = fixture.factory({ identity });
			const pending = queries.forTenant(binding).query({ name: "byRankAscFirst" });
			await eventually(() => inside);
			// The page is inside its resolver: close aborts it at once and waits for it to settle,
			// which it does as soon as the resolver returns, within the 1000 ms bound.
			const closing = queries.close();
			expect(await pending).toEqual(UNAVAILABLE);
			expect(await queries.forTenant(binding).query({ name: "byRankAscFirst" })).toEqual(
				UNAVAILABLE,
			);
			setTimeout(held.open, 50);
			const closed = await closing.then(
				() => "closed",
				(error: unknown) => error,
			);
			expect(closed).toBe("closed");
			// Idempotent: a later close waits on the same, finished cleanup.
			expect(await queries.close().then(() => "closed")).toBe("closed");
			// Closing the factory never closed the executor's workers.
			expect((await fixture.executor.query("SELECT 1 AS one")).rows[0]?.one).toBe(1);
		},
		LONG,
	);

	test(
		"close with a statement in flight beyond 1000 ms rejects QueryCloseError, then resolves once drained",
		async () => {
			const identity = blocking(SLOW_STATEMENT);
			const queries = fixture.factory({ identity });
			const pending = queries.forTenant(binding).query({ name: "byRankAscFirst" });
			await eventually(() => identity.started);
			await nextTurn(20);
			const first = await rejectionOf(queries.close());
			expect(first).toBeInstanceOf(QueryCloseError);
			expect(first).toMatchObject({
				name: "QueryCloseError",
				code: "QUERY_CLOSE_FAILED",
				message: "Authorized query cleanup incomplete",
			});
			expect(first.cause).toBeUndefined();
			expect(await pending).toEqual(UNAVAILABLE);
			// The lease's own deadline ends the page; a later close then resolves.
			let resolved = false;
			for (let attempt = 0; attempt < 20 && !resolved; attempt++) {
				const outcome = await queries.close().then(
					() => true,
					(error: unknown) => {
						expect(error).toBeInstanceOf(QueryCloseError);
						return false;
					},
				);
				resolved = outcome;
			}
			expect(resolved).toBe(true);
			await eventually(() => {
				const { events } = fixture.recorder;
				return (
					events.filter((event) => event === "exit").length ===
					events.filter((event) => event === "terminate").length
				);
			});
		},
		LONG,
	);
});
