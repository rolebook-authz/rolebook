/**
 * ROLEBOOK-69 / ROLEBOOK-35 black-box acceptance tests for named authorized queries on a real
 * PostgreSQL server. Written from the frozen specification and the built public declarations only:
 * everything here drives `createPostgresAuthorizedQueries(...).forTenant(...).query(...)` and
 * compares it with the canonical `sharing.forTenant(...).authorize(...)` decision over the same state.
 *
 * Instrumentation lives entirely in the caller-owned pool source handed to `createPgExecutor`: it
 * counts connection acquisitions, can hold acquisitions pending, records statements, can rewrite
 * the database clock reading of `readPostgresAuthorizationClock` (to move the page's database time
 * deterministically), and can run a hook between two statements of a page.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	definePolicy,
	trustedResource,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	createVersionedSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type SharingResourceConfigurations,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import { Pool, type PoolClient } from "pg";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresAuthorizedQueries,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	QueryCloseError,
	QueryConfigurationError,
	sharingTables,
	type AuthorizedQueries,
	type CreatePostgresAuthorizedQueriesOptions,
	type ParameterizedSqlExecutor,
	type PgPoolConnection,
	type PgPoolSource,
	type PostgresSharingAdapter,
	type QueryDefinition,
	type QueryIdentityResolver,
	type QueryPredicate,
	type QueryRequest,
	type QueryResult,
	type QueryTenantBinding,
	type TenantAuthorizedQueries,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

type Scalar = string | number | boolean | null;
type ColumnName = "title" | "rank" | "pinned" | "big" | "cat";
interface Row {
	readonly id: string;
	readonly title: string | null;
	readonly rank: number | null;
	readonly pinned: boolean | null;
	readonly big: number | null;
	readonly cat: string | null;
	readonly secret: boolean;
}
interface SortSpec {
	readonly column: ColumnName;
	readonly type: "string" | "integer" | "boolean";
	readonly direction: "asc" | "desc";
	readonly nulls: "first" | "last";
}
type Page = Extract<QueryResult, { ok: true }>["page"];

const ENVIRONMENT = "acceptance";
const TABLE = "doc_items";
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

const utf8 = (value: string) => Buffer.from(value, "utf8");
const binaryCompare = (left: string, right: string) => Buffer.compare(utf8(left), utf8(right));
const user = (id: string): ResourceRef => ({ type: "user", id });
const doc = (id: string) => ({ type: "document", id });

function compareValues(type: SortSpec["type"], left: Scalar, right: Scalar): number {
	if (type === "string") return binaryCompare(String(left), String(right));
	if (type === "boolean") return Number(left) - Number(right);
	return Number(left) - Number(right);
}

/** The spec's total key order: null rank, then value in the declared direction, then ID ascending. */
function orderRows(rows: readonly Row[], sort: SortSpec): string[] {
	const nullRank = (value: Scalar) =>
		sort.nulls === "first" ? (value === null ? 0 : 1) : value === null ? 1 : 0;
	return [...rows]
		.sort((a, b) => {
			const left = a[sort.column];
			const right = b[sort.column];
			const rank = nullRank(left) - nullRank(right);
			if (rank !== 0) return rank;
			if (left !== null && right !== null) {
				const value = compareValues(sort.type, left, right);
				if (value !== 0) return sort.direction === "asc" ? value : -value;
			}
			return binaryCompare(a.id, b.id);
		})
		.map((row) => row.id);
}

function matches(row: Row, predicate: QueryPredicate, types: Record<ColumnName, SortSpec["type"]>) {
	const field = predicate.field as ColumnName;
	const value = row[field];
	if (predicate.op === "isNull") return (value === null) === predicate.value;
	if (value === null) return false;
	if (predicate.op === "in") return predicate.value.some((candidate) => candidate === value);
	const order = compareValues(types[field], value, predicate.value);
	switch (predicate.op) {
		case "eq":
			return order === 0;
		case "gt":
			return order > 0;
		case "gte":
			return order >= 0;
		case "lt":
			return order < 0;
		case "lte":
			return order <= 0;
	}
	return false;
}

function mulberry32(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function required<T>(value: T | undefined | null, what = "value"): T {
	if (value === undefined || value === null) throw new Error(`missing ${what}`);
	return value;
}

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const allow = (permission: string) => ({ effect: "allow" as const, permission });
const POLICY_DOCUMENT = {
	version: "named-query-acceptance-v1",
	resources: {
		tenant: { actions: ["read"] },
		document: { actions: ["read", "update"], parent: "tenant" },
	},
	roles: {
		owner: { scope: "document", rules: [allow("document:read"), allow("document:update")] },
		viewer: { scope: "document", rules: [allow("document:read")] },
		blocked: { scope: "document", rules: [{ effect: "deny", permission: "document:read" }] },
		cond_viewer: {
			scope: "document",
			rules: [
				{
					effect: "allow",
					permission: "document:read",
					where: { fact: "resource.secret", operator: "notEquals", value: true },
				},
			],
		},
		tenant_viewer: { scope: "tenant", rules: [allow("document:read")] },
		tenant_reader: {
			scope: "tenant",
			rules: [
				{
					effect: "allow",
					permission: "document:read",
					where: { fact: "resource.secret", operator: "notEquals", value: true },
				},
			],
		},
		late_reader: {
			scope: "tenant",
			rules: [
				{
					effect: "allow",
					permission: "document:read",
					where: { fact: "resource.rank", operator: "greaterThanOrEqual", value: 2100 },
				},
			],
		},
	},
};
const policy = definePolicy(POLICY_DOCUMENT as never) as RolebookPolicy;

const fullOps = ["eq", "in", "gt", "gte", "lt", "lte", "isNull"] as const;
const FILTERS = {
	rank: { column: "rank", type: "integer", operators: [...fullOps], disclosable: true },
	title: { column: "title", type: "string", operators: [...fullOps], disclosable: true },
	pinned: {
		column: "pinned",
		type: "boolean",
		operators: ["eq", "in", "isNull"],
		disclosable: true,
	},
	big: { column: "big", type: "integer", operators: [...fullOps], disclosable: true },
	cat: { column: "cat", type: "string", operators: ["eq", "in"], disclosable: true },
} as const satisfies QueryDefinition["filters"];
const COLUMN_TYPES: Record<ColumnName, SortSpec["type"]> = {
	title: "string",
	rank: "integer",
	pinned: "boolean",
	big: "integer",
	cat: "string",
};

function definition(
	name: string,
	sort: SortSpec,
	filters: QueryDefinition["filters"] = {},
	overrides: Partial<QueryDefinition> = {},
): QueryDefinition {
	return {
		name,
		version: "v1",
		resourceType: "document",
		action: "read",
		schemaVersion: "s1",
		table: TABLE,
		tenantColumn: "tenant_id",
		idColumn: "id",
		filters,
		sort: { ...sort, disclosable: true },
		...overrides,
	};
}

const ORACLE_SORTS: SortSpec[] = [];
for (const [column, type] of [
	["title", "string"],
	["rank", "integer"],
	["pinned", "boolean"],
] as const)
	for (const direction of ["asc", "desc"] as const)
		for (const nulls of ["first", "last"] as const)
			ORACLE_SORTS.push({ column, type, direction, nulls });
const sortName = (sort: SortSpec) => `o_${sort.column}_${sort.direction}_${sort.nulls}`;
const RANK_ASC_FIRST: SortSpec = {
	column: "rank",
	type: "integer",
	direction: "asc",
	nulls: "first",
};
const RANK_ASC_LAST: SortSpec = {
	column: "rank",
	type: "integer",
	direction: "asc",
	nulls: "last",
};
const TITLE_ASC_LAST: SortSpec = {
	column: "title",
	type: "string",
	direction: "asc",
	nulls: "last",
};
const BIG_ASC_FIRST: SortSpec = {
	column: "big",
	type: "integer",
	direction: "asc",
	nulls: "first",
};

const REGISTRY: QueryDefinition[] = [
	...ORACLE_SORTS.map((sort) => definition(sortName(sort), sort, FILTERS)),
	definition("f_all", RANK_ASC_LAST, FILTERS),
	definition("u_rank", RANK_ASC_FIRST, {}, { action: "update" }),
	definition("s_big", BIG_ASC_FIRST, FILTERS),
];

const suite = postgresTestUrl ? describe : describe.skip;
suite("ROLEBOOK-69/35 named authorized queries acceptance (real PostgreSQL)", () => {
	const schema = `nq_acceptance_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 16,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema} -c statement_timeout=60000`,
	});
	const admin = (sql: string, values?: readonly unknown[]) =>
		pool.query(sql, values ? [...values] : undefined);

	// --- caller-owned pool source instrumentation -------------------------------------------------
	const io = {
		connects: 0,
		hold: false,
		held: [] as Array<(connection: PgPoolConnection) => void>,
		clockOverride: undefined as number | undefined,
		log: undefined as Array<{ readonly conn: number; readonly sql: string }> | undefined,
		afterQuery: undefined as ((sql: string) => Promise<void>) | undefined,
		/** Replace the rows a statement returned, to model malformed driver output. */
		mutate: undefined as
			| ((sql: string, rows: Record<string, unknown>[]) => Record<string, unknown>[] | undefined)
			| undefined,
		releases: [] as unknown[],
	};
	let connectionSeq = 0;
	function wrapClient(client: PoolClient): PgPoolConnection {
		const id = ++connectionSeq;
		return {
			on: client.on.bind(client),
			removeListener: client.removeListener.bind(client),
			async query(sql, values) {
				io.log?.push({ conn: id, sql });
				const result = await client.query(sql, values ? [...values] : undefined);
				if (io.clockOverride !== undefined && sql.includes("pg_current_snapshot()")) {
					const row = result.rows[0];
					if (row) row.evaluated_at = new Date(io.clockOverride);
				}
				const mutate = io.mutate;
				const replaced = mutate ? mutate(sql, result.rows) : undefined;
				if (replaced) result.rows = replaced;
				const hook = io.afterQuery;
				if (hook) await hook(sql);
				return result;
			},
			release(error) {
				io.releases.push(error);
				client.release(error);
			},
		};
	}
	const source: PgPoolSource = {
		connect() {
			io.connects++;
			if (io.hold) return new Promise<PgPoolConnection>((resolve) => io.held.push(resolve));
			return pool.connect().then(wrapClient);
		},
	};
	const executor = createPgExecutor(source);

	// --- Sharing stack ----------------------------------------------------------------------------
	const descriptor = {
		resourceType: "document",
		table: TABLE,
		// Unqualified table: the hierarchy control profile must be explicit (never search_path).
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "shr",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource(
				{ type: "document", id: String(row.id) },
				[{ type: "tenant", id: String(row.tenant_id) }],
				{
					secret: row.secret === true,
					rank: typeof row.rank === "number" ? row.rank : null,
				},
			),
	};
	const tables = sharingTables(descriptor);
	const store = createPostgresPolicyStore({ executor, schema });
	const fencePolicy = createPostgresPolicyFence({ schema });
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const sharingIdentity = {
		async resolvePrincipal(input: { readonly tenantId: string; readonly subject: ResourceRef }) {
			return (await projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		// Strict listing pages read the identity this sharing instance answers from: the projection.
		pageIdentity: { source: sharingIdentity, resolver: projection.identity },
	});
	const resourceConfig = (documentAdapter: PostgresSharingAdapter) => ({
		document: {
			adapter: documentAdapter,
			ownershipRole: "owner",
			memberRoles: { viewer: "viewer", blocked: "blocked", cond_viewer: "cond_viewer" },
			actions: { read: "document:read", update: "document:update" },
			management: {
				members: "document:update",
				invitations: "document:update",
				ownership: "document:update",
			},
		},
	});
	const K1 = generateListingCursorKey();
	const K2 = generateListingCursorKey();
	const K3 = generateListingCursorKey();
	async function versionedSharing(
		documentAdapter: PostgresSharingAdapter = adapter,
		policyStore = store,
	): Promise<VersionedResourceSharing<SharingResourceConfigurations>> {
		return createVersionedSharing({
			definition: defineSharing({ policy, resources: resourceConfig(documentAdapter) } as never),
			policyStore,
			identity: sharingIdentity as never,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			listingCursorKey: K1,
		}) as Promise<VersionedResourceSharing<SharingResourceConfigurations>>;
	}

	// The factory's identity resolver: the real local projection, observed and optionally replaced.
	const resolver = {
		calls: [] as Array<{
			readonly tenantId: string;
			readonly subject: ResourceRef;
			readonly evaluatedAt: string;
		}>,
		hook: undefined as undefined | ((resolved: unknown) => unknown),
	};
	const identity: QueryIdentityResolver<ParameterizedSqlExecutor> = {
		async resolveQueryPrincipalInTransaction(input) {
			resolver.calls.push({
				tenantId: input.tenantId,
				subject: { type: input.subject.type, id: input.subject.id },
				evaluatedAt: input.evaluatedAt,
			});
			const resolved = await projection.identity.resolveQueryPrincipalInTransaction(input);
			const hook = resolver.hook;
			return (hook ? hook(resolved) : resolved) as typeof resolved;
		},
	};

	let sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	let baseOptions: CreatePostgresAuthorizedQueriesOptions;
	let qf: AuthorizedQueries;
	const factories: AuthorizedQueries[] = [];
	function factory(overrides: Partial<CreatePostgresAuthorizedQueriesOptions> = {}) {
		const created = createPostgresAuthorizedQueries({ ...baseOptions, ...overrides });
		factories.push(created);
		return created;
	}

	// --- data helpers -----------------------------------------------------------------------------
	async function addIdentity(
		tenantId: string,
		id: string,
		options: {
			readonly eligible?: boolean;
			readonly assignments?: readonly unknown[];
			readonly groups?: readonly ResourceRef[];
			readonly expiresAt?: string;
		} = {},
	) {
		await admin(
			`INSERT INTO identity_projection (tenant_id, id, subject_type, eligible, revision, assignments, groups, attributes, expires_at)
			 VALUES ($1, $2, 'user', $3, 1, $4::jsonb, $5::jsonb, '{}', $6)`,
			[
				tenantId,
				id,
				options.eligible ?? true,
				JSON.stringify(options.assignments ?? []),
				JSON.stringify(options.groups ?? []),
				options.expiresAt ?? null,
			],
		);
	}
	function row(id: string, values: Partial<Omit<Row, "id">> = {}): Row {
		return {
			id,
			title: values.title ?? null,
			rank: values.rank ?? null,
			pinned: values.pinned ?? null,
			big: values.big ?? null,
			cat: values.cat ?? null,
			secret: values.secret ?? false,
		};
	}
	async function insertAppRows(tenantId: string, rows: readonly Row[]) {
		for (const item of rows)
			await admin(
				`INSERT INTO ${TABLE} (tenant_id, id, version, title, rank, pinned, big, cat, secret)
				 VALUES ($1, $2, '1', $3, $4, $5, $6, $7, $8)`,
				[tenantId, item.id, item.title, item.rank, item.pinned, item.big, item.cat, item.secret],
			);
	}
	/** Application rows plus their sole owner, created through the adapter's own initialization. */
	async function addDocs(
		tenantId: string,
		rows: readonly Row[],
		owner: string | ((row: Row) => string),
	) {
		await insertAppRows(tenantId, rows);
		for (const item of rows) {
			const ownerId = typeof owner === "function" ? owner(item) : owner;
			const result = await executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				adapter.initializeResourceInTransaction(tx, {
					tenantId,
					resourceId: item.id,
					owner: user(ownerId),
					actor: user(ownerId),
					occurredAt: new Date(),
				}),
			);
			expect(result).toBe("applied");
		}
	}
	async function addMember(
		tenantId: string,
		resourceId: string,
		subject: ResourceRef,
		role: string,
		expiresAt: string | null = null,
	) {
		await admin(
			`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
			 VALUES ($1, $2, $3, $4, $5, clock_timestamp(), 'user', 'seed', $6)`,
			[tenantId, resourceId, subject.type, subject.id, role, expiresAt],
		);
	}
	async function oracle(
		tenantId: string,
		actor: ResourceRef,
		ids: readonly string[],
		action = "read",
	): Promise<Set<string>> {
		const scoped = sharing.forTenant({ tenantId, actor });
		const allowed = new Set<string>();
		for (const id of ids) {
			const decision = await scoped.authorize({ resource: doc(id), action });
			if (decision.allowed) allowed.add(id);
		}
		return allowed;
	}

	// --- result helpers ---------------------------------------------------------------------------
	const cursorLengths = new Set<number>();
	const cursorPattern = /^[A-Za-z0-9_-]+$/;
	const PAGE_KEYS = [
		"completion",
		"consistency",
		"evaluatedAt",
		"exhausted",
		"items",
		"queryVersion",
		"schemaVersion",
		"traversal",
	];
	function pageOf(result: QueryResult, versions = { queryVersion: "v1", schemaVersion: "s1" }) {
		if (!result.ok) throw new Error(`expected a page, got ${result.code}`);
		expect(Object.keys(result).sort()).toEqual(["ok", "page"]);
		const page = result.page;
		expect(Object.keys(page).sort()).toEqual(
			[...PAGE_KEYS, ...(page.exhausted ? [] : ["nextCursor"])].sort(),
		);
		expect(typeof page.exhausted).toBe("boolean");
		expect(["complete", "budget_limited"]).toContain(page.completion);
		if (page.exhausted) {
			expect(page.completion).toBe("complete");
			expect(page.nextCursor).toBeUndefined();
		} else {
			const cursor = required(page.nextCursor, "nextCursor");
			expect(cursorPattern.test(cursor)).toBe(true);
			expect(cursor.length).toBeLessThanOrEqual(12_000);
			cursorLengths.add(cursor.length);
		}
		expect(Number.isSafeInteger(page.evaluatedAt)).toBe(true);
		expect(page.evaluatedAt).toBeGreaterThanOrEqual(0);
		if (io.clockOverride === undefined)
			expect(Math.abs(page.evaluatedAt - Date.now())).toBeLessThan(120_000);
		else expect(page.evaluatedAt).toBe(io.clockOverride);
		expect(page.queryVersion).toBe(versions.queryVersion);
		expect(page.schemaVersion).toBe(versions.schemaVersion);
		expect(page.consistency).toBe("local-snapshot");
		expect(page.traversal).toBe("live");
		expect(Array.isArray(page.items)).toBe(true);
		for (const item of page.items) {
			expect(Object.keys(item).sort()).toEqual(["id", "type"]);
			expect(item.type).toBe("document");
			expect(typeof item.id).toBe("string");
		}
		return page;
	}
	const ids = (page: Page) => page.items.map((item) => item.id);
	function failure(result: QueryResult, code: string) {
		expect(result).toEqual({ ok: false, code } as never);
		expect(Object.keys(result).sort()).toEqual(["code", "ok"]);
	}
	async function walk(
		facade: TenantAuthorizedQueries,
		request: Omit<QueryRequest, "limit" | "cursor">,
		limits: number | readonly number[],
	): Promise<{ readonly ids: string[]; readonly pages: Page[] }> {
		const collected: string[] = [];
		const pages: Page[] = [];
		let cursor: string | undefined;
		for (let index = 0; index < 3000; index++) {
			const limit = typeof limits === "number" ? limits : required(limits[index % limits.length]);
			const result = await facade.query({
				...request,
				limit,
				...(cursor === undefined ? {} : { cursor }),
			});
			const page = pageOf(result);
			expect(page.items.length).toBeLessThanOrEqual(limit);
			if (page.completion === "complete" && !page.exhausted) expect(page.items.length).toBe(limit);
			pages.push(page);
			collected.push(...ids(page));
			if (page.exhausted) {
				expect(new Set(collected).size).toBe(collected.length);
				return { ids: collected, pages };
			}
			cursor = page.nextCursor;
		}
		throw new Error("traversal did not terminate");
	}
	async function first(facade: TenantAuthorizedQueries, request: QueryRequest) {
		return pageOf(await facade.query(request));
	}
	const bind = (
		tenantId: string,
		actorId: string,
		extra: Partial<QueryTenantBinding> = {},
		queries: AuthorizedQueries = qf,
	) => queries.forTenant({ tenantId, actor: user(actorId), sessionBinding: "session-1", ...extra });

	async function connectsDuring<T>(
		work: () => Promise<T>,
	): Promise<{ value: T; connects: number }> {
		const before = io.connects;
		const value = await work();
		return { value, connects: io.connects - before };
	}

	// --- fixture data -----------------------------------------------------------------------------
	const TITLES = [
		"alpha",
		"Alpha",
		"ALPHA",
		"b",
		"B",
		"a b",
		"a-b",
		"ab",
		"a_b",
		"Z",
		"z",
		"é",
		"e",
		"ä",
		"á",
		"ａ",
		"ｚ",
		"\u{1F600}",
		"\u{1F600}a",
		"日本",
		"ß",
		"ss",
		"İ",
		"i",
		"Ω",
		"x' OR '1'='1",
	];
	const SPECIAL_IDS = [
		"D-1",
		"d-10",
		"d-9",
		"d-é",
		"d-ｚ",
		"d-\u{1F600}",
		"d-Z",
		"d-a",
		"d' OR '1'='1",
		'd"; DROP TABLE doc_items; --',
	];
	const t1Rows: Row[] = [];
	const t2Rows: Row[] = [];
	const t1 = { alice: user("alice"), o1: user("o1"), o2: user("o2") };

	beforeAll(async () => {
		await admin(`CREATE SCHEMA ${schema}`);
		await admin(
			`CREATE TABLE ${TABLE} (
				tenant_id text NOT NULL,
				id text NOT NULL,
				version text NOT NULL,
				title text COLLATE "en-x-icu",
				rank integer,
				pinned boolean,
				big bigint,
				cat varchar(40),
				secret boolean NOT NULL DEFAULT false,
				PRIMARY KEY (tenant_id, id)
			)`,
		);
		// Supporting indexes the specification requires: (tenant, sort, id) in binary collation per
		// declared ordering (a backward scan serves the opposite direction), and the filter columns.
		for (const column of ["title", "rank", "pinned", "big"]) {
			const collate = column === "title" ? ' COLLATE "C"' : "";
			for (const nulls of ["FIRST", "LAST"])
				await admin(
					`CREATE INDEX ${TABLE}_${column}_${nulls.toLowerCase()} ON ${TABLE} (tenant_id COLLATE "C", ${column}${collate} ASC NULLS ${nulls}, id COLLATE "C")`,
				);
		}
		await admin(`CREATE INDEX ${TABLE}_cat ON ${TABLE} (tenant_id COLLATE "C", cat COLLATE "C")`);
		await admin(
			"CREATE TABLE identity_projection (tenant_id text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL, expires_at timestamptz, subject_type text NOT NULL DEFAULT 'user', groups jsonb NOT NULL DEFAULT '[]', attributes jsonb NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, id))",
		);
		for (const migration of createResourceSharingMigrations(descriptor)) await admin(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await admin(migration.sql);
		sharing = await versionedSharing();
		baseOptions = {
			adapter,
			sharing,
			identity,
			queries: REGISTRY,
			listingCursorKey: [K1],
			environmentId: ENVIRONMENT,
		};
		qf = factory();

		// Tenant t1: the oracle corpus. Mixed ownership, direct, group and assignment grants, denies
		// and conditional grants; t2 shares some IDs to prove tenant isolation.
		const random = mulberry32(69_35);
		const pick = <T>(values: readonly T[]) =>
			required(values[Math.floor(random() * values.length)]);
		const idList = [...SPECIAL_IDS];
		for (let index = 0; idList.length < 150; index++) idList.push(`g-${index}`);
		for (const id of idList)
			t1Rows.push(
				row(id, {
					title: random() < 0.15 ? null : pick(TITLES),
					rank: random() < 0.15 ? null : pick([-3, -1, 0, 0, 1, 2, 2, 2, 5, 7, 12, 2147483647]),
					pinned: random() < 0.2 ? null : random() < 0.5,
					big: random() < 0.2 ? null : pick([0, 1, -1, 2 ** 40, MAX_SAFE, -MAX_SAFE]),
					cat: random() < 0.2 ? null : pick(["red", "blue", "green"]),
					secret: random() < 0.3,
				}),
			);
		const aliceAssignments: unknown[] = [];
		await addIdentity("t1", "o1");
		await addIdentity("t1", "o2");
		const memberships: Array<[string, ResourceRef, string]> = [];
		for (const item of t1Rows) {
			const roll = random();
			if (roll < 0.2) memberships.push([item.id, t1.alice, "viewer"]);
			else if (roll < 0.3) memberships.push([item.id, t1.alice, "blocked"]);
			else if (roll < 0.5) memberships.push([item.id, t1.alice, "cond_viewer"]);
			const team = random();
			if (team < 0.15) memberships.push([item.id, { type: "team", id: "eng" }, "viewer"]);
			else if (team < 0.22) memberships.push([item.id, { type: "team", id: "eng" }, "blocked"]);
			if (random() < 0.1)
				aliceAssignments.push({
					subject: t1.alice,
					role: "viewer",
					scope: { resource: doc(item.id), appliesTo: "self" },
				});
			if (random() < 0.15) memberships.push([item.id, t1.o2, "viewer"]);
		}
		await addIdentity("t1", "alice", {
			assignments: aliceAssignments,
			groups: [{ type: "team", id: "eng" }],
		});
		await addDocs("t1", t1Rows, (item) => (item.id.endsWith("3") ? "o2" : "o1"));
		for (const [id, subject, role] of memberships) {
			if (subject.id === "o2" && role === "viewer") {
				// o2 may already own this one; a member row for the owner is harmless but skip it.
				const owned = await admin(
					`SELECT 1 FROM ${tables.owner} WHERE tenant_id = 't1' AND resource_id = $1 AND subject_id = 'o2'`,
					[id],
				);
				if (owned.rows.length > 0) continue;
			}
			await addMember("t1", id, subject, role);
		}
		for (const id of ["d-9", "d-10", "d-é", "t2-only-1", "t2-only-2"])
			t2Rows.push(row(id, { title: "t2", rank: 1, pinned: true, big: 1, cat: "red" }));
		await addIdentity("t2", "o1");
		await addIdentity("t2", "alice");
		await addDocs("t2", t2Rows, "o1");
		for (const item of t2Rows) await addMember("t2", item.id, t1.alice, "viewer");
	}, 300_000);

	afterAll(async () => {
		try {
			for (const created of factories) await created.close().catch(() => undefined);
			await admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120_000);

	// ============================================================================================
	describe("oracle: every page walk equals the canonical decision", () => {
		test("t1 corpus has a real mix of allowed and denied resources", async () => {
			const allIds = t1Rows.map((item) => item.id);
			const allowed = await oracle("t1", t1.alice, allIds);
			expect(allowed.size).toBeGreaterThan(allIds.length * 0.15);
			expect(allowed.size).toBeLessThan(allIds.length * 0.85);
		});

		for (const actorId of ["alice", "o1", "o2"]) {
			test(`${actorId}: 12 sort variants (string/integer/boolean, asc/desc, nulls first/last)`, async () => {
				const allowed = await oracle(
					"t1",
					user(actorId),
					t1Rows.map((item) => item.id),
				);
				const allowedRows = t1Rows.filter((item) => allowed.has(item.id));
				const facade = bind("t1", actorId);
				for (const sort of ORACLE_SORTS) {
					const walked = await walk(facade, { name: sortName(sort) }, [7, 3, 11]);
					expect(walked.ids).toEqual(orderRows(allowedRows, sort));
					for (const id of walked.ids) expect(allowed.has(id)).toBe(true);
				}
			}, 180_000);
		}

		test("page boundaries at every small limit land inside equal-value runs and the null boundary", async () => {
			const allowed = await oracle(
				"t1",
				t1.alice,
				t1Rows.map((item) => item.id),
			);
			const allowedRows = t1Rows.filter((item) => allowed.has(item.id));
			const facade = bind("t1", "alice");
			for (const sort of [
				ORACLE_SORTS[2],
				ORACLE_SORTS[5],
				ORACLE_SORTS[9],
				{ ...RANK_ASC_LAST },
			] as SortSpec[]) {
				for (const limit of [1, 2, 4]) {
					const walked = await walk(facade, { name: sortName(sort) }, limit);
					expect(walked.ids).toEqual(orderRows(allowedRows, sort));
				}
			}
		}, 300_000);

		test("a query registered for another action returns exactly that action's grants", async () => {
			for (const actorId of ["o2", "alice"]) {
				const allowed = await oracle(
					"t1",
					user(actorId),
					t1Rows.map((item) => item.id),
					"update",
				);
				const walked = await walk(bind("t1", actorId), { name: "u_rank" }, 9);
				expect(walked.ids).toEqual(
					orderRows(
						t1Rows.filter((item) => allowed.has(item.id)),
						RANK_ASC_FIRST,
					),
				);
			}
		}, 120_000);

		test("tenant isolation: same IDs in another tenant never leak, either way", async () => {
			const t1Walk = await walk(bind("t1", "alice"), { name: "o_rank_asc_first" }, 50);
			expect(t1Walk.ids.some((id) => id.startsWith("t2-only"))).toBe(false);
			const t2Walk = await walk(bind("t2", "alice"), { name: "o_rank_asc_first" }, 50);
			expect(t2Walk.ids).toEqual(orderRows(t2Rows, RANK_ASC_FIRST));
			const t1Ids = new Set(t1Rows.map((item) => item.id));
			for (const id of t2Walk.ids) expect(t1Ids.has(id) || id.startsWith("t2-only")).toBe(true);
		});

		test("an actor with no projection row, or an ineligible one, is unavailable, not an empty page", async () => {
			failure(await bind("t1", "nobody").query({ name: "o_rank_asc_first" }), "QUERY_UNAVAILABLE");
			await addIdentity("t1", "ineligible", { eligible: false });
			failure(
				await bind("t1", "ineligible").query({ name: "o_rank_asc_first" }),
				"QUERY_UNAVAILABLE",
			);
		});
	});

	// ============================================================================================
	describe("binary UTF-8 ordering and keyset edges", () => {
		const titles = ["b", "B", "a", "á", "ｚ", "\u{1F600}", "z", "Z", "a b", "ab"];
		const tuRows: Row[] = [];
		beforeAll(async () => {
			titles.forEach((title, index) => tuRows.push(row(`u${index}`, { title, rank: index % 3 })));
			for (const id of ["u-ｚ", "u-\u{1F600}", "u-Z", "u-a"])
				tuRows.push(row(id, { title: "same", rank: 1 }));
			tuRows.push(row("n2", { title: null }), row("n1", { title: null }));
			await addIdentity("tu", "uo");
			await addDocs("tu", tuRows, "uo");
		}, 120_000);

		test("string sort is UTF-8 byte order, not locale or UTF-16 order, ties by ID ascending", async () => {
			const byTitle = (title: string) =>
				tuRows.filter((item) => item.title === title).map((item) => item.id);
			const asc = ["B", "Z", "a", "a b", "ab", "b", "same", "z", "á", "ｚ", "\u{1F600}"];
			const expectedAsc = asc.flatMap((title) =>
				title === "same" ? ["u-Z", "u-a", "u-ｚ", "u-\u{1F600}"] : byTitle(title),
			);
			const facade = bind("tu", "uo");
			for (const limit of [100, 1, 3]) {
				expect((await walk(facade, { name: "o_title_asc_last" }, limit)).ids).toEqual([
					...expectedAsc,
					"n1",
					"n2",
				]);
				expect((await walk(facade, { name: "o_title_asc_first" }, limit)).ids).toEqual([
					"n1",
					"n2",
					...expectedAsc,
				]);
				const expectedDesc = [...asc]
					.reverse()
					.flatMap((title) =>
						title === "same" ? ["u-Z", "u-a", "u-ｚ", "u-\u{1F600}"] : byTitle(title),
					);
				expect((await walk(facade, { name: "o_title_desc_last" }, limit)).ids).toEqual([
					...expectedDesc,
					"n1",
					"n2",
				]);
				expect((await walk(facade, { name: "o_title_desc_first" }, limit)).ids).toEqual([
					"n1",
					"n2",
					...expectedDesc,
				]);
			}
		}, 120_000);

		test("integer desc keeps ID ascending inside equal values on both sides of each page cut", async () => {
			const facade = bind("tu", "uo");
			for (const sort of ORACLE_SORTS.filter((item) => item.column === "rank"))
				for (const limit of [1, 2, 5])
					expect((await walk(facade, { name: sortName(sort) }, limit)).ids).toEqual(
						orderRows(tuRows, sort),
					);
		}, 120_000);

		test("string range filters compare in binary order too", async () => {
			const facade = bind("tu", "uo");
			const cases: QueryPredicate[] = [
				{ field: "title", op: "gt", value: "Z" },
				{ field: "title", op: "lt", value: "a" },
				{ field: "title", op: "gte", value: "á" },
				{ field: "title", op: "lte", value: "ｚ" },
				{ field: "title", op: "gt", value: "ｚ" },
			];
			for (const predicate of cases)
				expect(
					(await walk(facade, { name: "o_title_asc_last", filters: [predicate] }, 100)).ids,
				).toEqual(
					orderRows(
						tuRows.filter((item) => matches(item, predicate, COLUMN_TYPES)),
						TITLE_ASC_LAST,
					),
				);
		});
	});

	// ============================================================================================
	describe("filters", () => {
		const tfRows: Row[] = [];
		const ranks = [null, -2, 0, 1, 1, 5, 7, 7, 12, 2147483647, -2147483648];
		const titles = [
			"alpha",
			"b",
			"B",
			"é",
			"\u{1F600}",
			"' OR 1=1 --",
			"%",
			"_",
			"a%",
			"SECRET-TITLE-MARKER",
			null,
		];
		const bigs = [null, 0, 1, -1, 2 ** 40, MAX_SAFE, -MAX_SAFE, 123];
		const cats = ["red", "blue", null, "green"];
		const pinned = [true, false, null];
		const injectionIds = [
			"x' OR '1'='1",
			'a"; DROP TABLE doc_items; --',
			"$1",
			"%",
			"_",
			"\\",
			"f-é",
			"f-\u{1F600}",
			"f-ｚ",
		];
		const facade = () => bind("tf", "fo");
		const expectFilter = async (filters: QueryPredicate[], limits: number | number[] = 100) => {
			const walked = await walk(facade(), { name: "f_all", filters }, limits);
			expect(walked.ids).toEqual(
				orderRows(
					tfRows.filter((item) =>
						filters.every((predicate) => matches(item, predicate, COLUMN_TYPES)),
					),
					RANK_ASC_LAST,
				),
			);
			return walked;
		};
		beforeAll(async () => {
			const idList = [...injectionIds];
			for (let index = 0; idList.length < 44; index++)
				idList.push(`f${String(index).padStart(2, "0")}`);
			idList.forEach((id, index) =>
				tfRows.push(
					row(id, {
						rank: ranks[index % ranks.length] ?? null,
						title: titles[index % titles.length] ?? null,
						big: bigs[index % bigs.length] ?? null,
						cat: cats[index % cats.length] ?? null,
						pinned: pinned[index % pinned.length] ?? null,
					}),
				),
			);
			await addIdentity("tf", "fo");
			await addDocs("tf", tfRows, "fo");
		}, 120_000);

		test("empty conjunction matches every tenant row; omitted and empty filters agree", async () => {
			await expectFilter([]);
			const omitted = await walk(facade(), { name: "f_all" }, 100);
			expect(omitted.ids).toHaveLength(tfRows.length);
		});

		test("every operator on every type that permits it, null excluded from eq/in/ranges", async () => {
			const cases: QueryPredicate[][] = [
				[{ field: "rank", op: "eq", value: 7 }],
				[{ field: "rank", op: "eq", value: 0 }],
				[{ field: "rank", op: "in", value: [1, 5, 12] }],
				[{ field: "rank", op: "gt", value: 1 }],
				[{ field: "rank", op: "gte", value: 1 }],
				[{ field: "rank", op: "lt", value: 1 }],
				[{ field: "rank", op: "lte", value: 1 }],
				[{ field: "rank", op: "lt", value: 2147483647 }],
				[{ field: "rank", op: "isNull", value: true }],
				[{ field: "rank", op: "isNull", value: false }],
				[{ field: "title", op: "eq", value: "b" }],
				[{ field: "title", op: "eq", value: "B" }],
				[{ field: "title", op: "in", value: ["é", "alpha", "\u{1F600}"] }],
				[{ field: "title", op: "gt", value: "b" }],
				[{ field: "title", op: "gte", value: "b" }],
				[{ field: "title", op: "lt", value: "a" }],
				[{ field: "title", op: "lte", value: "alpha" }],
				[{ field: "title", op: "isNull", value: true }],
				[{ field: "title", op: "isNull", value: false }],
				[{ field: "pinned", op: "eq", value: true }],
				[{ field: "pinned", op: "eq", value: false }],
				[{ field: "pinned", op: "in", value: [false] }],
				[{ field: "pinned", op: "in", value: [true, false] }],
				[{ field: "pinned", op: "isNull", value: true }],
				[{ field: "pinned", op: "isNull", value: false }],
				[{ field: "big", op: "eq", value: MAX_SAFE }],
				[{ field: "big", op: "eq", value: -MAX_SAFE }],
				[{ field: "big", op: "gt", value: 2 ** 31 }],
				[{ field: "big", op: "gte", value: -1 }],
				[{ field: "big", op: "lt", value: 0 }],
				[{ field: "big", op: "lte", value: 2 ** 40 }],
				[{ field: "big", op: "in", value: [0, 123, MAX_SAFE] }],
				[{ field: "big", op: "isNull", value: true }],
				[{ field: "cat", op: "eq", value: "red" }],
				[{ field: "cat", op: "in", value: ["blue", "green"] }],
				[
					{ field: "rank", op: "gte", value: 0 },
					{ field: "rank", op: "lte", value: 7 },
					{ field: "pinned", op: "eq", value: true },
				],
				[
					{ field: "rank", op: "gt", value: -3 },
					{ field: "rank", op: "gt", value: 0 },
					{ field: "cat", op: "in", value: ["red", "green"] },
					{ field: "big", op: "isNull", value: false },
				],
			];
			for (const filters of cases) await expectFilter(filters);
			await expectFilter([{ field: "rank", op: "isNull", value: false }], [2, 5]);
		}, 120_000);

		test("-0 is normalized to 0 and both select the same rows", async () => {
			const zero = await expectFilter([{ field: "rank", op: "eq", value: 0 }]);
			const negative = await expectFilter([{ field: "rank", op: "eq", value: -0 }]);
			expect(negative.ids).toEqual(zero.ids);
			await expectFilter([{ field: "big", op: "in", value: [-0, 1] }]);
		});

		test("contradictory valid conjunctions give an empty, complete, exhausted page", async () => {
			for (const filters of [
				[
					{ field: "rank", op: "gt", value: 5 },
					{ field: "rank", op: "lt", value: 3 },
				],
				[
					{ field: "rank", op: "eq", value: 1 },
					{ field: "rank", op: "eq", value: 2 },
				],
				[
					{ field: "rank", op: "isNull", value: true },
					{ field: "rank", op: "eq", value: 1 },
				],
				[
					{ field: "title", op: "isNull", value: true },
					{ field: "title", op: "isNull", value: false },
				],
				[{ field: "title", op: "eq", value: "no such title" }],
			] as QueryPredicate[][]) {
				const page = await first(facade(), { name: "f_all", filters });
				expect(page.items).toEqual([]);
				expect(page.exhausted).toBe(true);
				expect(page.completion).toBe("complete");
			}
		});

		test("SQL injection strings as filter values and IDs only ever match literally", async () => {
			const walked = await expectFilter([{ field: "title", op: "eq", value: "' OR 1=1 --" }]);
			expect(walked.ids.length).toBeGreaterThan(0);
			for (const value of [
				"%",
				"_",
				"a%",
				"x' OR '1'='1",
				'"; DROP TABLE doc_items; --',
				"$1",
				"\\",
			])
				await expectFilter([{ field: "title", op: "eq", value }]);
			await expectFilter([{ field: "cat", op: "in", value: ["red' OR '1'='1", "%"] }]);
			const all = await walk(facade(), { name: "f_all" }, 7);
			for (const id of injectionIds) expect(all.ids).toContain(id);
			expect(
				Number(
					(await admin(`SELECT count(*) AS n FROM ${TABLE} WHERE tenant_id = 'tf'`)).rows[0]?.n,
				),
			).toBe(tfRows.length);
		});

		test("reordered equivalent filters and in-sets accept each other's cursors", async () => {
			const forward: QueryPredicate[] = [
				{ field: "rank", op: "in", value: [12, -2, 1, 5, 7] },
				{ field: "title", op: "isNull", value: false },
				{ field: "big", op: "gt", value: -MAX_SAFE },
			];
			const reordered: QueryPredicate[] = [
				{ field: "big", op: "gt", value: -MAX_SAFE },
				{ field: "title", op: "isNull", value: false },
				{ field: "rank", op: "in", value: [1, 5, 7, 12, -2] },
			];
			const expected = (await expectFilter(forward)).ids;
			const page1 = await first(facade(), { name: "f_all", filters: forward, limit: 2 });
			const continued = pageOf(
				await facade().query({
					name: "f_all",
					filters: reordered,
					limit: 100,
					cursor: required(page1.nextCursor),
				}),
			);
			expect([...ids(page1), ...ids(continued)]).toEqual(expected);
			const zero = await first(facade(), {
				name: "f_all",
				filters: [{ field: "rank", op: "gte", value: 0 }],
				limit: 1,
			});
			const viaNegativeZero = pageOf(
				await facade().query({
					name: "f_all",
					filters: [{ field: "rank", op: "gte", value: -0 }],
					limit: 1,
					cursor: required(zero.nextCursor),
				}),
			);
			expect(viaNegativeZero.items).toHaveLength(1);
			const strings = await first(facade(), {
				name: "f_all",
				filters: [{ field: "title", op: "in", value: ["b", "B", "é", "alpha"] }],
				limit: 1,
			});
			pageOf(
				await facade().query({
					name: "f_all",
					filters: [{ field: "title", op: "in", value: ["é", "alpha", "B", "b"] }],
					limit: 1,
					cursor: required(strings.nextCursor),
				}),
			);
		});

		test("results carry no raw filter or sort values, no counts", async () => {
			const result = await facade().query({
				name: "f_all",
				filters: [{ field: "title", op: "eq", value: "SECRET-TITLE-MARKER" }],
			});
			const page = pageOf(result);
			expect(page.items.length).toBeGreaterThan(0);
			const text = JSON.stringify(result);
			expect(text.includes("SECRET-TITLE-MARKER")).toBe(false);
			expect(/count|total|scanned|denied/i.test(Object.keys(page).join(","))).toBe(false);
		});
	});

	// ============================================================================================
	describe("request validation", () => {
		const facade = () => bind("tf", "fo");
		const invalid = async (request: unknown) => {
			const marker = "ECHO-MARKER-7f3a";
			const { value, connects } = await connectsDuring(() =>
				facade().query(request as QueryRequest),
			);
			failure(value, "INVALID_REQUEST");
			expect(JSON.stringify(value).includes(marker)).toBe(false);
			expect(connects).toBe(0);
		};
		const pred = (predicate: unknown) => ({ name: "f_all", filters: [predicate] });

		test("unknown query, filter, operator and keys", async () => {
			await invalid({ name: "ECHO-MARKER-7f3a" });
			await invalid({ name: "f_all'; DROP TABLE doc_items; --" });
			await invalid(pred({ field: "ECHO-MARKER-7f3a", op: "eq", value: 1 }));
			await invalid(pred({ field: "rank; DROP", op: "eq", value: 1 }));
			await invalid(pred({ field: "secret", op: "eq", value: true }));
			await invalid(pred({ field: "rank", op: "like", value: "1" }));
			await invalid(pred({ field: "rank", op: "neq", value: 1 }));
			await invalid(pred({ field: "cat", op: "gt", value: "a" }));
			await invalid(pred({ field: "cat", op: "isNull", value: true }));
			await invalid(pred({ field: "pinned", op: "gt", value: true }));
			await invalid(pred({ field: "pinned", op: "lte", value: false }));
			await invalid({ name: "f_all", sort: "title" });
			await invalid({ name: "f_all", action: "update" });
			await invalid({ name: "f_all", extra: "ECHO-MARKER-7f3a" });
			await invalid(pred({ field: "rank", op: "eq", value: 1, extra: true }));
			await invalid(pred({ field: "rank", op: "eq" }));
			await invalid(pred({ field: "rank", value: 1 }));
		});

		test("wrong shapes and types, no conversions", async () => {
			for (const request of [null, undefined, "f_all", 42, [], { filters: [] }])
				await invalid(request);
			await invalid({ name: 7 });
			await invalid({ name: "f_all", filters: {} });
			await invalid({ name: "f_all", filters: "rank=1" });
			await invalid({ name: "f_all", filters: [null] });
			await invalid({ name: "f_all", filters: [[]] });
			await invalid(pred({ field: 1, op: "eq", value: 1 }));
			await invalid(pred({ field: "rank", op: 1, value: 1 }));
			await invalid(pred({ field: "rank", op: "eq", value: "1" }));
			await invalid(pred({ field: "rank", op: "eq", value: true }));
			await invalid(pred({ field: "rank", op: "eq", value: null }));
			await invalid(pred({ field: "rank", op: "eq", value: [1] }));
			await invalid(pred({ field: "rank", op: "eq", value: 1.5 }));
			await invalid(pred({ field: "rank", op: "eq", value: 2 ** 53 }));
			await invalid(pred({ field: "rank", op: "eq", value: -(2 ** 53) }));
			await invalid(pred({ field: "rank", op: "eq", value: Number.NaN }));
			await invalid(pred({ field: "rank", op: "eq", value: Number.POSITIVE_INFINITY }));
			await invalid(pred({ field: "rank", op: "gt", value: "5" }));
			await invalid(pred({ field: "title", op: "eq", value: 5 }));
			await invalid(pred({ field: "title", op: "gt", value: true }));
			await invalid(pred({ field: "pinned", op: "eq", value: 1 }));
			await invalid(pred({ field: "pinned", op: "eq", value: "true" }));
			await invalid(pred({ field: "rank", op: "isNull", value: 1 }));
			await invalid(pred({ field: "rank", op: "isNull", value: "true" }));
			await invalid(pred({ field: "rank", op: "isNull", value: null }));
			await invalid(pred({ field: "rank", op: "in", value: 1 }));
			await invalid({ name: "f_all", cursor: 12 });
			await invalid({ name: "f_all", cursor: { position: 1 } });
			await invalid({ name: "f_all", cursor: null });
		});

		test("in-sets: 1..32 distinct homogeneous non-null scalars", async () => {
			const thirtyTwo = Array.from({ length: 32 }, (_, index) => index);
			pageOf(
				await facade().query(pred({ field: "rank", op: "in", value: thirtyTwo }) as QueryRequest),
			);
			pageOf(await facade().query(pred({ field: "rank", op: "in", value: [1] }) as QueryRequest));
			await invalid(pred({ field: "rank", op: "in", value: [] }));
			await invalid(pred({ field: "rank", op: "in", value: [...thirtyTwo, 32] }));
			await invalid(pred({ field: "rank", op: "in", value: [1, "2"] }));
			await invalid(pred({ field: "title", op: "in", value: ["a", 1] }));
			await invalid(pred({ field: "pinned", op: "in", value: [true, 0] }));
			await invalid(pred({ field: "rank", op: "in", value: [1, null] }));
			await invalid(pred({ field: "rank", op: "in", value: [1, [2]] }));
			await invalid(pred({ field: "rank", op: "in", value: [1, 1] }));
			await invalid(pred({ field: "rank", op: "in", value: [0, -0] }));
			await invalid(pred({ field: "title", op: "in", value: ["a", "a"] }));
			await invalid(pred({ field: "pinned", op: "in", value: [true, true] }));
			await invalid(pred({ field: "rank", op: "in", value: [1, 1.5] }));
		});

		test("exact duplicate predicates, also after -0 normalization, are rejected", async () => {
			await invalid({
				name: "f_all",
				filters: [
					{ field: "rank", op: "eq", value: 1 },
					{ field: "rank", op: "eq", value: 1 },
				],
			});
			await invalid({
				name: "f_all",
				filters: [
					{ field: "rank", op: "eq", value: 0 },
					{ field: "rank", op: "eq", value: -0 },
				],
			});
			await invalid({
				name: "f_all",
				filters: [
					{ field: "rank", op: "isNull", value: true },
					{ field: "rank", op: "isNull", value: true },
				],
			});
			await invalid({
				name: "f_all",
				filters: [
					{ field: "title", op: "in", value: ["a", "b"] },
					{ field: "title", op: "in", value: ["b", "a"] },
				],
			});
			// Same field, different predicates: allowed.
			pageOf(
				await facade().query({
					name: "f_all",
					filters: [
						{ field: "rank", op: "gt", value: 0 },
						{ field: "rank", op: "gt", value: 1 },
					],
				}),
			);
		});

		test("limit is an integer 1..100 and defaults to 25", async () => {
			for (const limit of [0, 101, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10", null, true])
				await invalid({ name: "f_all", limit });
			expect((await first(facade(), { name: "f_all", limit: 1 })).items).toHaveLength(1);
			expect((await first(facade(), { name: "f_all", limit: 100 })).items).toHaveLength(44);
			expect((await first(facade(), { name: "f_all" })).items).toHaveLength(25);
		});

		test("string values: at most 512 UTF-16 units, no unpaired surrogate, NUL, C0 or DEL", async () => {
			const eq = (value: string) => pred({ field: "title", op: "eq", value });
			pageOf(await facade().query(eq("a".repeat(512)) as QueryRequest));
			pageOf(await facade().query(eq("\u{1F600}".repeat(256)) as QueryRequest));
			await invalid(eq("a".repeat(513)));
			await invalid(eq(`${"\u{1F600}".repeat(256)}a`));
			await invalid(eq("\uD800"));
			await invalid(eq("a\uDC00b"));
			await invalid(eq("\uDFFF\uD800"));
			await invalid(eq("a\u0000b"));
			await invalid(eq("a\u0001b"));
			await invalid(eq("line\nbreak"));
			await invalid(eq("a\u007fb"));
			await invalid(pred({ field: "title", op: "in", value: ["ok", "\uD800"] }));
			await invalid(pred({ field: "title", op: "gt", value: "\u0000" }));
		});

		test("at most 16 predicates; size and node bounds", async () => {
			const predicates = (count: number) =>
				Array.from({ length: count }, (_, index) => ({
					field: "rank",
					op: "gt",
					value: index - 100,
				}));
			pageOf(await facade().query({ name: "f_all", filters: predicates(16) } as QueryRequest));
			await invalid({ name: "f_all", filters: predicates(17) });
			// 16 KiB UTF-8: 16 string predicates of 512 three-byte characters is 24 KiB; 8 is 12 KiB.
			const wide = (count: number) =>
				Array.from({ length: count }, (_, index) => ({
					field: "title",
					op: "eq",
					value: `${index}`.padEnd(512, "€"),
				}));
			pageOf(await facade().query({ name: "f_all", filters: wide(8) } as QueryRequest));
			await invalid({ name: "f_all", filters: wide(16) });
			// 512 nodes: 16 in-sets of 32 integers are far above it whatever the node accounting.
			const inSets = (count: number) =>
				Array.from({ length: count }, (_, index) => ({
					field: "rank",
					op: "in",
					value: Array.from({ length: 32 }, (_, value) => index * 100 + value),
				}));
			pageOf(await facade().query({ name: "f_all", filters: inSets(4) } as QueryRequest));
			await invalid({ name: "f_all", filters: inSets(16) });
		});

		test("accessor-backed request properties are refused without throwing", async () => {
			const request = {};
			Object.defineProperty(request, "name", {
				enumerable: true,
				get() {
					throw new Error("ECHO-MARKER-7f3a");
				},
			});
			await invalid(request);
		});

		test("validation order: request errors win over a bad cursor", async () => {
			await invalid({ name: "no_such_query", cursor: "garbage" });
			await invalid({ name: "f_all", limit: 0, cursor: "garbage" });
			await invalid({
				name: "f_all",
				filters: [{ field: "nope", op: "eq", value: 1 }],
				cursor: "x",
			});
		});
	});

	// ============================================================================================
	describe("forTenant binding validation", () => {
		const valid = { tenantId: "tf", actor: user("fo"), sessionBinding: "session-1" };
		const throwsConfig = (binding: unknown) => {
			let caught: unknown;
			try {
				qf.forTenant(binding as QueryTenantBinding);
			} catch (error) {
				caught = error;
			}
			expectConfigurationError(caught);
		};

		test("a valid binding is captured synchronously without I/O", async () => {
			const before = io.connects;
			qf.forTenant(valid);
			qf.forTenant({ ...valid, context: { region: "eu", nested: { list: [1, "a", true, null] } } });
			qf.forTenant({ ...valid, sessionBinding: "s".repeat(128) });
			qf.forTenant({ ...valid, sessionBinding: "\u{1F600}".repeat(64) });
			qf.forTenant({ ...valid, tenantId: "t".repeat(128) });
			await turn();
			expect(io.connects).toBe(before);
		});

		test("reserved context keys, non-plain context and context beyond Core bounds throw", () => {
			throwsConfig({ ...valid, context: { tenantId: "other" } });
			throwsConfig({ ...valid, context: { sharingRevision: "7" } });
			throwsConfig({ ...valid, context: { region: "eu", tenantId: "tf" } });
			throwsConfig({ ...valid, context: [] });
			throwsConfig({ ...valid, context: "eu" });
			throwsConfig({ ...valid, context: new Date() });
			throwsConfig({ ...valid, context: { when: new Date() } });
			throwsConfig({ ...valid, context: { fn: () => 1 } });
			throwsConfig({
				...valid,
				context: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`k${index}`, index])),
			});
			let deep: unknown = 1;
			for (let index = 0; index < 20; index++) deep = { deep };
			throwsConfig({ ...valid, context: { deep } });
		});

		test("sessionBinding must be a non-empty valid string of at most 128 units without C0/DEL", () => {
			const { sessionBinding: _omitted, ...withoutSession } = valid;
			throwsConfig(withoutSession);
			for (const sessionBinding of [
				"",
				"s".repeat(129),
				`${"\u{1F600}".repeat(64)}a`,
				"a\u0000",
				"a\u0001",
				"a\u001f",
				"a\u007f",
				"\uD800",
				"a\uDC00",
				42,
				null,
				["s"],
			])
				throwsConfig({ ...valid, sessionBinding });
		});

		test("tenant, actor, extra keys and non-object bindings throw", () => {
			throwsConfig({ ...valid, tenantId: "" });
			throwsConfig({ ...valid, tenantId: "t".repeat(129) });
			throwsConfig({ ...valid, tenantId: "a\u0001" });
			throwsConfig({ ...valid, tenantId: 7 });
			throwsConfig({ ...valid, actor: { type: "user", id: "" } });
			throwsConfig({ ...valid, actor: { type: "user" } });
			throwsConfig({ ...valid, actor: "fo" });
			throwsConfig({ ...valid, extra: true });
			throwsConfig({ actor: valid.actor, sessionBinding: "s" });
			throwsConfig(null);
			throwsConfig("tf");
		});

		test("the binding is captured: mutating the caller's objects later changes nothing", async () => {
			const context: Record<string, unknown> = { region: "eu" };
			const binding = { ...valid, context };
			const facade = qf.forTenant(binding);
			const page1 = await first(facade, { name: "f_all", limit: 1 });
			context.region = "us";
			binding.sessionBinding = "session-2";
			const page2 = pageOf(
				await facade.query({ name: "f_all", limit: 1, cursor: required(page1.nextCursor) }),
			);
			expect(page2.items).toHaveLength(1);
		});
	});

	// ============================================================================================
	describe("registry and factory construction", () => {
		const base = () => definition("valid_query", RANK_ASC_FIRST, { rank: FILTERS.rank });
		function rejects(
			overrides: Partial<CreatePostgresAuthorizedQueriesOptions> | Record<string, unknown>,
		) {
			let caught: unknown;
			try {
				createPostgresAuthorizedQueries({
					...baseOptions,
					queries: [base()],
					...overrides,
				} as never);
			} catch (error) {
				caught = error;
			}
			expectConfigurationError(caught);
		}
		const rejectsQuery = (mutate: (query: Record<string, unknown>) => unknown) => {
			const query = structuredClone(base()) as unknown as Record<string, unknown>;
			const result = mutate(query);
			rejects({ queries: [(result ?? query) as QueryDefinition] });
		};
		const accepts = (queries: QueryDefinition[]) => {
			const created = createPostgresAuthorizedQueries({ ...baseOptions, queries });
			factories.push(created);
			return created;
		};

		test("bounds and grammars of names, versions and identifiers", () => {
			accepts([base()]);
			accepts([
				{ ...base(), name: `a${"b".repeat(63)}`, version: "V-1_x", schemaVersion: "S_2-y" },
			]);
			for (const name of ["", "1query", "q uery", "q.x", "q/x", `a${"b".repeat(64)}`, "ｑ", 7])
				rejectsQuery((query) => {
					query.name = name;
				});
			for (const version of ["", "1", "v 1", `v${"1".repeat(64)}`, null])
				rejectsQuery((query) => {
					query.version = version;
				});
			for (const schemaVersion of ["", "-s", "s!", `s${"1".repeat(64)}`])
				rejectsQuery((query) => {
					query.schemaVersion = schemaVersion;
				});
			for (const table of [
				"public.doc_items",
				'"doc_items"',
				"doc-items",
				"1doc",
				`d${"o".repeat(63)}`,
				"",
			])
				rejectsQuery((query) => {
					query.table = table;
				});
			for (const column of ["tenant id", "public.tenant_id", "tenant_id;", ""])
				rejectsQuery((query) => {
					query.tenantColumn = column;
				});
			for (const column of ["id)", "lower(id)", "", `i${"d".repeat(63)}`])
				rejectsQuery((query) => {
					query.idColumn = column;
				});
			for (const environmentId of ["", "1env", "env x", `e${"n".repeat(64)}`, "env.prod"])
				rejects({ environmentId });
		});

		test("source mapping must equal the adapter descriptor", () => {
			rejectsQuery((query) => {
				query.table = "other_table";
			});
			rejectsQuery((query) => {
				query.table = "DOC_ITEMS";
			});
			rejectsQuery((query) => {
				query.tenantColumn = "id";
			});
			rejectsQuery((query) => {
				query.idColumn = "title";
			});
		});

		test("resource type and action must be configured names", () => {
			for (const resourceType of ["folder", "tenant", "Document", ""])
				rejectsQuery((query) => {
					query.resourceType = resourceType;
				});
			for (const action of ["delete", "document:read", "READ", ""])
				rejectsQuery((query) => {
					query.action = action;
				});
		});

		test("filters: names, operators, types, disclosable, count, codecs", () => {
			const filter = (value: unknown, name = "rank") =>
				rejectsQuery((query) => {
					query.filters = { [name]: value };
				});
			filter({ ...FILTERS.rank, operators: [] });
			filter({ ...FILTERS.rank, operators: ["eq", "eq"] });
			filter({ ...FILTERS.rank, operators: ["eq", "like"] });
			filter({ ...FILTERS.rank, operators: "eq" });
			filter(
				{ column: "pinned", type: "boolean", operators: ["eq", "gt"], disclosable: true },
				"pinned",
			);
			filter(
				{ column: "pinned", type: "boolean", operators: ["lte"], disclosable: true },
				"pinned",
			);
			filter({ ...FILTERS.rank, type: "date" });
			filter({ ...FILTERS.rank, type: "number" });
			filter({ ...FILTERS.rank, disclosable: false });
			const { disclosable: _d, ...undisclosed } = FILTERS.rank;
			filter(undisclosed);
			filter({ ...FILTERS.rank, extra: 1 });
			filter({ ...FILTERS.rank, column: "rank; DROP" });
			filter({ ...FILTERS.rank, column: "public.rank" });
			filter(FILTERS.rank, "1rank");
			filter(FILTERS.rank, "ra nk");
			filter(FILTERS.rank, `r${"a".repeat(64)}`);
			rejectsQuery((query) => {
				query.filters = Object.fromEntries(
					Array.from({ length: 17 }, (_, index) => [`f${index}`, FILTERS.rank]),
				);
			});
			accepts([
				{
					...base(),
					filters: Object.fromEntries(
						Array.from({ length: 16 }, (_, index) => [`f${index}`, FILTERS.rank]),
					),
				},
			]);
			rejectsQuery((query) => {
				query.filters = [FILTERS.rank];
			});
			// The same column registered with incompatible codecs: sort vs filter, filter vs filter.
			rejectsQuery((query) => {
				query.filters = { rank: { ...FILTERS.rank, type: "string" } };
			});
			rejectsQuery((query) => {
				query.filters = { a: FILTERS.title, b: { ...FILTERS.title, type: "integer" } };
			});
		});

		test("sort: type, direction, nulls, disclosable, shape", () => {
			const sort = (value: unknown) =>
				rejectsQuery((query) => {
					query.sort = value;
				});
			sort({ ...base().sort, direction: "up" });
			sort({ ...base().sort, nulls: "middle" });
			sort({ ...base().sort, type: "decimal" });
			sort({ ...base().sort, disclosable: false });
			const { disclosable: _d, ...undisclosed } = base().sort;
			sort(undisclosed);
			sort({ ...base().sort, column: "lower(rank)" });
			sort({ ...base().sort, extra: true });
			sort([base().sort]);
		});

		test("exact definition shape, unique names, 1..64 queries", () => {
			rejectsQuery((query) => {
				query.extra = 1;
			});
			rejectsQuery((query) => {
				delete query.schemaVersion;
			});
			rejectsQuery((query) => {
				delete query.filters;
			});
			rejects({ queries: [base(), base()] });
			const many = (count: number) =>
				Array.from({ length: count }, (_, index) => ({ ...base(), name: `q${index}` }));
			accepts(many(64));
			rejects({ queries: many(65) });
		});

		test("cursor keys: explicit, 1..8, valid", () => {
			const { listingCursorKey: _k, ...withoutKey } = baseOptions;
			let caught: unknown;
			try {
				createPostgresAuthorizedQueries(withoutKey as never);
			} catch (error) {
				caught = error;
			}
			expectConfigurationError(caught);
			rejects({ listingCursorKey: [] });
			rejects({ listingCursorKey: Array.from({ length: 9 }, () => generateListingCursorKey()) });
			rejects({ listingCursorKey: "short" });
			rejects({ listingCursorKey: [K1, "short"] });
			rejects({ listingCursorKey: new Uint8Array(4) });
			accepts([base()]);
			factories.push(
				createPostgresAuthorizedQueries({
					...baseOptions,
					listingCursorKey: Array.from({ length: 8 }, () => generateListingCursorKey()),
				}),
			);
			factories.push(createPostgresAuthorizedQueries({ ...baseOptions, listingCursorKey: K1 }));
		});

		test("options are exact and every capability is checked", async () => {
			rejects({ extra: true });
			rejects({
				identity: {
					resolvePrincipalInTransaction: projection.identity.resolvePrincipalInTransaction,
				} as never,
			});
			rejects({ identity: undefined as never });
			rejects({ queries: "f_all" as never });
			// An adapter whose executor is not an original createPgExecutor executor.
			const wrappedExecutor = {
				query: executor.query.bind(executor),
				transaction: executor.transaction.bind(executor),
			} as ParameterizedSqlExecutor;
			const foreignAdapter = createPostgresSharingAdapter({
				executor: wrappedExecutor,
				resource: descriptor,
				fencePolicy,
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			rejects({ adapter: foreignAdapter, sharing: await versionedSharing(foreignAdapter) });
			// A policy store on another executor.
			const otherExecutor = createPgExecutor(source);
			const otherStore = createPostgresPolicyStore({ executor: otherExecutor });
			rejects({ sharing: await versionedSharing(adapter, otherStore) });
			// No or a mismatched policy fence.
			const unfenced = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			// createVersionedSharing itself refuses an unfenced adapter, so pair it with the main one.
			rejects({ adapter: unfenced });
			const misfenced = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				fencePolicy: createPostgresPolicyFence({ tablePrefix: "elsewhere" }),
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			rejects({ adapter: misfenced, sharing: await versionedSharing(misfenced) });
			// Native UUID source keys are not part of this profile.
			const uuidAdapter = createPostgresSharingAdapter({
				executor,
				resource: { ...descriptor, resourceSqlType: "uuid" },
				fencePolicy,
				lockEligibleSubjects: projection.lockEligibleSubjects,
			});
			rejects({ adapter: uuidAdapter, sharing: await versionedSharing(uuidAdapter) });
			// A static (non-versioned) sharing instance.
			const staticSharing = createSharing({
				definition: defineSharing({ policy, resources: resourceConfig(adapter) } as never),
				identity: sharingIdentity as never,
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			});
			rejects({ sharing: staticSharing as never });
			rejects({ sharing: {} as never });
			rejects({ adapter: {} as never });
		});

		test("construction performs no database I/O, valid or invalid", async () => {
			const before = io.connects;
			for (let index = 0; index < 5; index++) factory();
			try {
				createPostgresAuthorizedQueries({ ...baseOptions, environmentId: "bad env" });
			} catch {
				// expected
			}
			try {
				createPostgresAuthorizedQueries({
					...baseOptions,
					queries: [{ ...base(), table: "missing" }],
				});
			} catch {
				// expected
			}
			// A column that does not exist is not detectable without I/O: construction succeeds, and
			// the query using it fails closed at run time.
			const ghost = factory({
				queries: [
					definition("ghost", RANK_ASC_FIRST, {
						ghost: { column: "no_such_col", type: "integer", operators: ["eq"], disclosable: true },
					}),
				],
			});
			await turn();
			expect(io.connects).toBe(before);
			failure(
				await bind("tf", "fo", {}, ghost).query({
					name: "ghost",
					filters: [{ field: "ghost", op: "eq", value: 1 }],
				}),
				"QUERY_UNAVAILABLE",
			);
		});

		test("QueryConfigurationError and QueryCloseError have fixed shapes", () => {
			const configuration = new QueryConfigurationError();
			expect(configuration).toBeInstanceOf(Error);
			expect(configuration.name).toBe("QueryConfigurationError");
			expect(configuration.code).toBe("QUERY_CONFIGURATION_INVALID");
			expect(configuration.message).toBe("Invalid authorized query configuration");
			const close = new QueryCloseError();
			expect(close).toBeInstanceOf(Error);
			expect(close.name).toBe("QueryCloseError");
			expect(close.code).toBe("QUERY_CLOSE_FAILED");
			expect(close.message).toBe("Authorized query cleanup incomplete");
			expect((close as { cause?: unknown }).cause).toBeUndefined();
		});
	});

	// ============================================================================================
	describe("cursors", () => {
		const tcRows: Row[] = [];
		const quoteHeavyTitle = '"\\'.repeat(256);
		const quoteHeavyId = '\\"'.repeat(64);
		beforeAll(async () => {
			for (let index = 0; index < 12; index++)
				tcRows.push(
					row(`c${String(index).padStart(2, "0")}`, {
						rank: index % 4,
						title: `t${index}`,
						pinned: index % 2 === 0,
					}),
				);
			tcRows.push(row(quoteHeavyId, { rank: 99, title: quoteHeavyTitle, pinned: true }));
			tcRows.push(row("c-null", { rank: null, title: null, pinned: null }));
			tcRows.push(
				row(`c-${"\u{1F600}".repeat(63)}`, {
					rank: 98,
					title: "\u{1F600}".repeat(256),
					pinned: false,
				}),
			);
			await addIdentity("tc", "co");
			await addIdentity("tc", "other");
			await addIdentity("tc2", "co");
			await addDocs("tc", tcRows, "co");
			for (const item of tcRows) await addMember("tc", item.id, user("other"), "viewer");
		}, 120_000);
		const facade = (extra: Partial<QueryTenantBinding> = {}, queries = qf) =>
			bind("tc", "co", extra, queries);
		async function cursorFor(
			request: QueryRequest = { name: "o_rank_asc_last", limit: 2 },
			extra = {},
		) {
			return required((await first(facade(extra), request)).nextCursor);
		}
		const expectCode = async (
			queries: TenantAuthorizedQueries,
			request: QueryRequest,
			code: string,
			expectedConnects?: number,
		) => {
			const { value, connects } = await connectsDuring(() => queries.query(request));
			failure(value, code);
			if (expectedConnects !== undefined) expect(connects).toBe(expectedConnects);
		};

		test("every cursor has one fixed length whatever the position, including worst-case escaping", async () => {
			const lengths = new Set<number>();
			for (const sort of ORACLE_SORTS)
				for (const page of (await walk(facade(), { name: sortName(sort) }, [1, 2])).pages)
					if (page.nextCursor) lengths.add(page.nextCursor.length);
			expect(lengths.size).toBe(1);
			const bigLengths = new Set<number>();
			for (const page of (await walk(facade(), { name: "s_big" }, 1)).pages)
				if (page.nextCursor) bigLengths.add(page.nextCursor.length);
			expect([...bigLengths]).toEqual([...lengths]);
		}, 120_000);

		test("a cursor continues exactly after the last processed candidate; limit may change", async () => {
			const expected = orderRows(tcRows, RANK_ASC_LAST);
			const walked = await walk(facade(), { name: "o_rank_asc_last" }, [1, 5, 2, 100]);
			expect(walked.ids).toEqual(expected);
		});

		test("tampered, truncated, extended, non-canonical and oversized cursors are INVALID_CURSOR without I/O", async () => {
			const cursor = await cursorFor();
			const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
			const flip = (text: string, index: number) => {
				const char = text[index] as string;
				const next = alphabet[(alphabet.indexOf(char) + 1) % 64] as string;
				return text.slice(0, index) + next + text.slice(index + 1);
			};
			const variants = [
				flip(cursor, 0),
				flip(cursor, Math.floor(cursor.length / 2)),
				flip(cursor, cursor.length - 1),
				cursor.slice(0, -1),
				cursor.slice(0, -4),
				cursor.slice(4),
				`${cursor}A`,
				`${cursor}AAAA`,
				`${cursor}=`,
				`${cursor}==`,
				cursor.replaceAll("-", "+").replaceAll("_", "/") === cursor
					? `+${cursor.slice(1)}`
					: cursor.replaceAll("-", "+").replaceAll("_", "/"),
				` ${cursor}`,
				`${cursor}\n`,
				"A".repeat(cursor.length),
				"A".repeat(12_000),
				"A".repeat(12_001),
				"' OR 1=1 --",
				"x",
				"%00",
			];
			for (const variant of variants)
				await expectCode(
					facade(),
					{ name: "o_rank_asc_last", limit: 2, cursor: variant },
					"INVALID_CURSOR",
					0,
				);
		});

		test("wrong tenant, wrong actor, wrong environment, wrong key and removed key are INVALID_CURSOR", async () => {
			const cursor = await cursorFor();
			const request = { name: "o_rank_asc_last", limit: 2, cursor };
			await expectCode(bind("tc2", "co"), request, "INVALID_CURSOR", 0);
			await expectCode(bind("tc", "other"), request, "INVALID_CURSOR", 0);
			await expectCode(
				facade({}, factory({ environmentId: "elsewhere" })),
				request,
				"INVALID_CURSOR",
				0,
			);
			await expectCode(
				facade({}, factory({ listingCursorKey: [K2] })),
				request,
				"INVALID_CURSOR",
				0,
			);
			await expectCode(
				facade({}, factory({ listingCursorKey: [K2, K3] })),
				request,
				"INVALID_CURSOR",
				0,
			);
			// The first stage that fails controls: wrong actor plus a changed filter is still invalid.
			await expectCode(
				bind("tc", "other"),
				{ ...request, filters: [{ field: "rank", op: "gt", value: 0 }] },
				"INVALID_CURSOR",
				0,
			);
		});

		test("a cursor of another sealed format under the same key is INVALID_CURSOR", async () => {
			const listing = await sharing
				.forTenant({ tenantId: "tc", actor: user("co") })
				.listAccessible({ type: "document", action: "read", limit: 1 });
			const foreign = required(listing.nextCursor, "listing cursor");
			await expectCode(
				facade(),
				{ name: "o_rank_asc_last", limit: 2, cursor: foreign },
				"INVALID_CURSOR",
				0,
			);
		});

		test("key rotation: the old key keeps opening while listed; the new first key seals", async () => {
			const old = await cursorFor();
			const rotated = factory({ listingCursorKey: [K2, K1] });
			const continued = pageOf(
				await facade({}, rotated).query({ name: "o_rank_asc_last", limit: 2, cursor: old }),
			);
			const sealedByK2 = required(continued.nextCursor);
			expect(sealedByK2.length).toBe(old.length);
			pageOf(
				await facade({}, factory({ listingCursorKey: [K2] })).query({
					name: "o_rank_asc_last",
					limit: 2,
					cursor: sealedByK2,
				}),
			);
			await expectCode(
				facade(),
				{ name: "o_rank_asc_last", limit: 2, cursor: sealedByK2 },
				"INVALID_CURSOR",
				0,
			);
			// Another instance with the same keyring and environment continues the traversal.
			pageOf(await facade({}, factory()).query({ name: "o_rank_asc_last", limit: 2, cursor: old }));
		});

		test("changed query name, filters, context or session are CURSOR_STALE_RESTART before any I/O", async () => {
			const filters: QueryPredicate[] = [{ field: "rank", op: "gte", value: 0 }];
			const context = { region: "eu", flags: { a: 1, b: [1, 2] } };
			const cursor = await cursorFor({ name: "o_rank_asc_last", limit: 2, filters }, { context });
			const same = { name: "o_rank_asc_last", limit: 3, filters, cursor };
			pageOf(await facade({ context: { flags: { b: [1, 2], a: 1 }, region: "eu" } }).query(same));
			await expectCode(
				facade({ context }),
				{ ...same, name: "o_rank_desc_last" },
				"CURSOR_STALE_RESTART",
				0,
			);
			await expectCode(facade({ context }), { ...same, name: "f_all" }, "CURSOR_STALE_RESTART", 0);
			await expectCode(facade({ context }), { ...same, filters: [] }, "CURSOR_STALE_RESTART", 0);
			await expectCode(
				facade({ context }),
				{ ...same, filters: [{ field: "rank", op: "gte", value: 1 }] },
				"CURSOR_STALE_RESTART",
				0,
			);
			await expectCode(facade({ context: {} }), same, "CURSOR_STALE_RESTART", 0);
			await expectCode(facade(), same, "CURSOR_STALE_RESTART", 0);
			await expectCode(
				facade({ context: { ...context, region: "us" } }),
				same,
				"CURSOR_STALE_RESTART",
				0,
			);
			await expectCode(
				facade({ context, sessionBinding: "session-2" }),
				same,
				"CURSOR_STALE_RESTART",
				0,
			);
		});

		test("a changed query definition under the same name is CURSOR_STALE_RESTART", async () => {
			const cursor = await cursorFor({ name: "o_rank_asc_last", limit: 2 });
			const request = { name: "o_rank_asc_last", limit: 2, cursor };
			const variant = (
				overrides: Partial<QueryDefinition>,
				filters: QueryDefinition["filters"] = FILTERS,
			) => factory({ queries: [definition("o_rank_asc_last", RANK_ASC_LAST, filters, overrides)] });
			pageOf(await facade({}, variant({})).query(request));
			await expectCode(facade({}, variant({ version: "v2" })), request, "CURSOR_STALE_RESTART", 0);
			await expectCode(
				facade({}, variant({ schemaVersion: "s2" })),
				request,
				"CURSOR_STALE_RESTART",
				0,
			);
			await expectCode(
				facade({}, variant({ sort: { ...RANK_ASC_LAST, direction: "desc", disclosable: true } })),
				request,
				"CURSOR_STALE_RESTART",
				0,
			);
			await expectCode(
				facade(
					{},
					variant(
						{},
						{
							...FILTERS,
							rank: { ...FILTERS.rank, operators: [...FILTERS.rank.operators].reverse() },
						},
					),
				),
				request,
				"CURSOR_STALE_RESTART",
				0,
			);
			await expectCode(facade({}, variant({}, {})), request, "CURSOR_STALE_RESTART", 0);
		});

		test("the 15-minute lease runs on database time: boundaries exact, issuedAt in the future stale, fresh lease per page", async () => {
			const page1 = await first(facade(), { name: "o_rank_asc_last", limit: 1 });
			const issuedAt = page1.evaluatedAt;
			const cursor = required(page1.nextCursor);
			const at = async (time: number, use = cursor) => {
				io.clockOverride = time;
				try {
					return await facade().query({ name: "o_rank_asc_last", limit: 1, cursor: use });
				} finally {
					io.clockOverride = undefined;
				}
			};
			try {
				failure(await at(issuedAt + 900_000), "CURSOR_STALE_RESTART");
				failure(await at(issuedAt + 3_600_000), "CURSOR_STALE_RESTART");
				failure(await at(issuedAt - 1), "CURSOR_STALE_RESTART");
				io.clockOverride = issuedAt;
				const same = pageOf(await facade().query({ name: "o_rank_asc_last", limit: 1, cursor }));
				io.clockOverride = issuedAt + 899_999;
				const late = pageOf(await facade().query({ name: "o_rank_asc_last", limit: 1, cursor }));
				expect(ids(late)).toEqual(ids(same));
				const renewed = required(late.nextCursor);
				io.clockOverride = issuedAt + 899_999 + 899_999;
				pageOf(await facade().query({ name: "o_rank_asc_last", limit: 1, cursor: renewed }));
				io.clockOverride = issuedAt + 899_999 + 900_000;
				failure(
					await facade().query({ name: "o_rank_asc_last", limit: 1, cursor: renewed }),
					"CURSOR_STALE_RESTART",
				);
			} finally {
				io.clockOverride = undefined;
			}
		});

		test("cursor text that is an injection string never reaches SQL", async () => {
			await expectCode(
				facade(),
				{ name: "o_rank_asc_last", cursor: "'; DELETE FROM doc_items; --" },
				"INVALID_CURSOR",
				0,
			);
			expect(
				Number(
					(await admin(`SELECT count(*) AS n FROM ${TABLE} WHERE tenant_id = 'tc'`)).rows[0]?.n,
				),
			).toBe(tcRows.length);
		});
	});

	// ============================================================================================
	describe("live traversal between pages", () => {
		const tlRows: Row[] = [];
		const lv = user("lv");
		const lo = user("lo");
		beforeAll(async () => {
			for (let index = 0; index < 20; index++)
				tlRows.push(row(`l${String(index).padStart(2, "0")}`, { rank: index }));
			await addIdentity("tl", "lo");
			await addIdentity("tl", "lv");
			await addDocs("tl", tlRows, "lo");
			for (let index = 0; index < 20; index += 2)
				await addMember("tl", `l${String(index).padStart(2, "0")}`, lv, "viewer");
		}, 120_000);
		const execute = (command: Record<string, unknown>) =>
			sharing
				.forTenant({ tenantId: "tl", actor: lo })
				.execute({ idempotencyKey: crypto.randomUUID(), ...command } as never);

		test("grant appears only after the cursor, revoke disappears, reorder follows the keyset", async () => {
			const facade = bind("tl", "lv");
			const page1 = await first(facade, { name: "o_rank_asc_last", limit: 3 });
			expect(ids(page1)).toEqual(["l00", "l02", "l04"]);
			expect(
				await execute({ kind: "grantRole", resource: doc("l01"), subject: lv, role: "viewer" }),
			).toMatchObject({ ok: true });
			expect(
				await execute({ kind: "grantRole", resource: doc("l07"), subject: lv, role: "viewer" }),
			).toMatchObject({ ok: true });
			expect(
				await execute({ kind: "revokeMember", resource: doc("l06"), subject: lv }),
			).toMatchObject({ ok: true });
			await admin(
				`UPDATE ${TABLE} SET rank = 100, version = '2' WHERE tenant_id = 'tl' AND id = 'l02'`,
			);
			const rest = [] as string[];
			let cursor = required(page1.nextCursor);
			for (;;) {
				const page = pageOf(await facade.query({ name: "o_rank_asc_last", limit: 3, cursor }));
				rest.push(...ids(page));
				if (page.exhausted) break;
				cursor = required(page.nextCursor);
			}
			expect(rest).toEqual(["l07", "l08", "l10", "l12", "l14", "l16", "l18", "l02"]);
			const allowed = await oracle(
				"tl",
				lv,
				tlRows.map((item) => item.id),
			);
			expect([...allowed].sort()).toEqual([
				"l00",
				"l01",
				"l02",
				"l04",
				"l07",
				"l08",
				"l10",
				"l12",
				"l14",
				"l16",
				"l18",
			]);
		});

		test("identity is re-resolved on every page: an ineligible actor is unavailable, then recovers", async () => {
			const facade = bind("tl", "lv");
			const before = resolver.calls.length;
			const page1 = await first(facade, { name: "o_rank_asc_last", limit: 2 });
			expect(resolver.calls.length).toBe(before + 1);
			const call = required(resolver.calls.at(-1));
			expect(call.tenantId).toBe("tl");
			expect(call.subject).toEqual(lv);
			expect(call.evaluatedAt).toBe(new Date(page1.evaluatedAt).toISOString());
			await admin(
				"UPDATE identity_projection SET eligible = false, revision = revision + 1 WHERE tenant_id = 'tl' AND id = 'lv'",
			);
			const cursor = required(page1.nextCursor);
			try {
				failure(
					await facade.query({ name: "o_rank_asc_last", limit: 2, cursor }),
					"QUERY_UNAVAILABLE",
				);
				expect(resolver.calls.length).toBe(before + 2);
			} finally {
				await admin(
					"UPDATE identity_projection SET eligible = true, revision = revision + 1 WHERE tenant_id = 'tl' AND id = 'lv'",
				);
			}
			pageOf(await facade.query({ name: "o_rank_asc_last", limit: 2, cursor }));
			expect(resolver.calls.length).toBe(before + 3);
		});

		test("resolver faults and invalid resolver output are unavailable", async () => {
			const facade = bind("tl", "lv");
			const cases: Array<(resolved: unknown) => unknown> = [
				() => {
					throw new Error("resolver down");
				},
				() => null,
				() => ({}),
				(resolved) => ({ ...(resolved as object), authority: "remote" }),
				(resolved) => ({
					...(resolved as object),
					principal: { ...(resolved as { principal: object }).principal, eligible: false },
				}),
				(resolved) => ({
					...(resolved as object),
					principal: { ...(resolved as { principal: object }).principal, subject: user("lo") },
				}),
				(resolved) => ({ ...(resolved as object), expiryDependencies: ["not-a-time"] }),
			];
			for (const hook of cases) {
				resolver.hook = hook;
				try {
					failure(await facade.query({ name: "o_rank_asc_last" }), "QUERY_UNAVAILABLE");
				} finally {
					resolver.hook = undefined;
				}
			}
			pageOf(await facade.query({ name: "o_rank_asc_last" }));
		});

		test("membership expiry and projection expiry are judged at the page's database time", async () => {
			const expiry = Date.now() + 86_400_000;
			const expiryIso = new Date(expiry).toISOString();
			await addIdentity("te", "eo");
			await addIdentity("te", "ev");
			const teRows = [row("e1", { rank: 1 }), row("e2", { rank: 2 }), row("e3", { rank: 3 })];
			await addDocs("te", teRows, "eo");
			await addMember("te", "e1", user("ev"), "viewer", expiryIso);
			await addMember("te", "e2", user("ev"), "viewer");
			await addMember("te", "e3", user("ev"), "viewer", expiryIso);
			const facade = bind("te", "ev");
			const at = async (time: number, request: QueryRequest) => {
				io.clockOverride = time;
				try {
					return await facade.query(request);
				} finally {
					io.clockOverride = undefined;
				}
			};
			io.clockOverride = expiry - 1;
			try {
				expect(ids(pageOf(await facade.query({ name: "o_rank_asc_last" })))).toEqual([
					"e1",
					"e2",
					"e3",
				]);
				const page1 = pageOf(await facade.query({ name: "o_rank_asc_last", limit: 1 }));
				expect(ids(page1)).toEqual(["e1"]);
				io.clockOverride = expiry;
				const page2 = pageOf(
					await facade.query({
						name: "o_rank_asc_last",
						limit: 5,
						cursor: required(page1.nextCursor),
					}),
				);
				expect(ids(page2)).toEqual(["e2"]);
				expect(ids(pageOf(await facade.query({ name: "o_rank_asc_last" })))).toEqual(["e2"]);
			} finally {
				io.clockOverride = undefined;
			}
			// The actor's own projection row expiring makes the actor ineligible: unavailable.
			await admin(
				"UPDATE identity_projection SET expires_at = $1, revision = revision + 1 WHERE tenant_id = 'te' AND id = 'ev'",
				[expiryIso],
			);
			io.clockOverride = expiry - 1;
			try {
				pageOf(await facade.query({ name: "o_rank_asc_last" }));
			} finally {
				io.clockOverride = undefined;
			}
			failure(await at(expiry, { name: "o_rank_asc_last" }), "QUERY_UNAVAILABLE");
		});

		test("a published policy change between pages is CURSOR_STALE_RESTART; the same effective policy is not", async () => {
			await addIdentity("tp", "po");
			await addDocs(
				"tp",
				[row("p1", { rank: 1 }), row("p2", { rank: 2 }), row("p3", { rank: 3 })],
				"po",
			);
			const facade = bind("tp", "po");
			const page1 = await first(facade, { name: "o_rank_asc_last", limit: 1 });
			const cursor = required(page1.nextCursor);
			const original = sharing.current();
			const changed = definePolicy({
				...POLICY_DOCUMENT,
				roles: {
					...POLICY_DOCUMENT.roles,
					auditor: { scope: "document", rules: [allow("document:read")] },
				},
			} as never) as RolebookPolicy;
			const saved = await sharing.policies.saveDraft({ policy: changed, actor: user("po") });
			if (!saved.ok) throw new Error(`saveDraft failed: ${saved.code}`);
			const published = await sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: original.generation,
				actor: user("po"),
			});
			if (!published.ok) throw new Error(`publish failed: ${published.code}`);
			let restored: { readonly ok: boolean } | undefined;
			try {
				await sharing.refresh();
				failure(
					await facade.query({ name: "o_rank_asc_last", limit: 1, cursor }),
					"CURSOR_STALE_RESTART",
				);
				// A page begun under the new policy continues under it.
				const fresh = await first(facade, { name: "o_rank_asc_last", limit: 1 });
				pageOf(
					await facade.query({
						name: "o_rank_asc_last",
						limit: 1,
						cursor: required(fresh.nextCursor),
					}),
				);
			} finally {
				restored = await sharing.policies.publish({
					digest: original.digest,
					expectedGeneration: sharing.current().generation,
					actor: user("po"),
				});
				await sharing.refresh();
			}
			expect(restored?.ok).toBe(true);
			// Back on the original effective policy, the original cursor is compatible again.
			expect(
				ids(pageOf(await facade.query({ name: "o_rank_asc_last", limit: 1, cursor }))),
			).toEqual(["p2"]);
		});

		test("custom roles are honoured, and a custom-role change between pages is CURSOR_STALE_RESTART", async () => {
			await addIdentity("tcr", "cro");
			await addIdentity("tcr", "crv");
			const rows = [row("r1", { rank: 1 }), row("r2", { rank: 2 }), row("r3", { rank: 3 })];
			await addDocs("tcr", rows, "cro");
			const define = async (name: `custom:${string}`) => {
				const listed = await sharing.customRoles.list({ tenantId: "tcr" });
				if (!listed.ok) throw new Error("list failed");
				const defined = await sharing.customRoles.define({
					tenantId: "tcr",
					resourceType: "document",
					name,
					template: "viewer",
					rules: [allow("document:read")],
					expectedRevision: listed.revision,
					actor: user("cro"),
				});
				if (!defined.ok) throw new Error(`define failed: ${defined.code}`);
			};
			await define("custom:reader");
			const granted = await sharing.forTenant({ tenantId: "tcr", actor: user("cro") }).execute({
				kind: "grantRole",
				resource: doc("r2"),
				subject: user("crv"),
				role: "custom:reader",
				idempotencyKey: crypto.randomUUID(),
			} as never);
			expect(granted).toMatchObject({ ok: true });
			const allowed = await oracle(
				"tcr",
				user("crv"),
				rows.map((item) => item.id),
			);
			expect([...allowed]).toEqual(["r2"]);
			expect((await walk(bind("tcr", "crv"), { name: "o_rank_asc_last" }, 10)).ids).toEqual(["r2"]);
			const page1 = await first(bind("tcr", "cro"), { name: "o_rank_asc_last", limit: 1 });
			await define("custom:reader2");
			failure(
				await bind("tcr", "cro").query({
					name: "o_rank_asc_last",
					limit: 1,
					cursor: required(page1.nextCursor),
				}),
				"CURSOR_STALE_RESTART",
			);
		});
	});

	// ============================================================================================
	describe("single snapshot and read-only pages", () => {
		test("writes committed between a page's candidate read and its hydration do not tear the page", async () => {
			const sv = user("sv");
			const steam = { type: "team", id: "steam" };
			await addIdentity("ts", "so");
			await addIdentity("ts", "sv", { groups: [steam] });
			const rows = Array.from({ length: 6 }, (_, index) => row(`s${index}`, { rank: index }));
			await addDocs("ts", rows, "so");
			for (const id of ["s0", "s1", "s2", "s3"]) await addMember("ts", id, sv, "viewer");
			await addMember("ts", "s4", steam, "viewer");
			const facade = bind("ts", "sv");
			const before = await oracle(
				"ts",
				sv,
				rows.map((item) => item.id),
			);
			expect([...before].sort()).toEqual(["s0", "s1", "s2", "s3", "s4"]);
			let fired = false;
			io.afterQuery = async (sql) => {
				if (fired || !sql.includes(TABLE)) return;
				fired = true;
				await admin(`DELETE FROM ${tables.member} WHERE tenant_id = 'ts' AND resource_id = 's1'`);
				await admin(
					`UPDATE ${tables.member} SET role = 'blocked' WHERE tenant_id = 'ts' AND resource_id = 's2'`,
				);
				await admin(
					"UPDATE identity_projection SET groups = '[]', revision = revision + 1 WHERE tenant_id = 'ts' AND id = 'sv'",
				);
				await admin(
					`UPDATE ${tables.member} SET role = 'cond_viewer' WHERE tenant_id = 'ts' AND resource_id = 's3'`,
				);
				await admin(
					`UPDATE ${TABLE} SET secret = true, version = '2' WHERE tenant_id = 'ts' AND id = 's3'`,
				);
				await admin(
					`UPDATE ${TABLE} SET rank = -1, version = '2' WHERE tenant_id = 'ts' AND id = 's0'`,
				);
				await admin(
					`INSERT INTO ${TABLE} (tenant_id, id, version, rank) VALUES ('ts', 's6', '1', 6)`,
				);
				await admin(
					`INSERT INTO ${tables.owner} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES ('ts', 's6', 'user', 'so', clock_timestamp(), 'user', 'so')`,
				);
				await admin(
					`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ('ts', 's6', 'user', 'sv', 'viewer', clock_timestamp(), 'user', 'seed'), ('ts', 's5', 'user', 'sv', 'viewer', clock_timestamp(), 'user', 'seed')`,
				);
			};
			let during: QueryResult;
			try {
				during = await facade.query({ name: "o_rank_asc_last" });
			} finally {
				io.afterQuery = undefined;
			}
			expect(fired).toBe(true);
			expect(ids(pageOf(during))).toEqual(["s0", "s1", "s2", "s3", "s4"]);
			const after = await oracle("ts", sv, ["s0", "s1", "s2", "s3", "s4", "s5", "s6"]);
			expect([...after].sort()).toEqual(["s0", "s5", "s6"]);
			expect(ids(pageOf(await facade.query({ name: "o_rank_asc_last" })))).toEqual([
				"s0",
				"s5",
				"s6",
			]);
		});

		test("a page is one SERIALIZABLE transaction on one connection and issues no DML or DDL", async () => {
			await admin("CREATE TABLE probe_log (tbl text NOT NULL, op text NOT NULL)");
			await admin(
				"CREATE FUNCTION probe_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO probe_log VALUES (TG_TABLE_NAME, TG_OP); RETURN NULL; END $$",
			);
			const probed = (
				await admin(
					"SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> 'probe_log'",
				)
			).rows.map((item) => String(item.tablename));
			expect(probed).toContain(TABLE);
			expect(probed).toContain(tables.member);
			for (const name of probed)
				await admin(
					`CREATE TRIGGER probe_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${name}" FOR EACH STATEMENT EXECUTE FUNCTION probe_fn()`,
				);
			try {
				const log: Array<{ readonly conn: number; readonly sql: string }> = [];
				io.log = log;
				let page: Page;
				try {
					page = pageOf(
						await bind("t1", "alice").query({
							name: "f_all",
							filters: [{ field: "rank", op: "gte", value: 0 }],
							limit: 5,
						}),
					);
					pageOf(
						await bind("t1", "alice").query({
							name: "f_all",
							filters: [{ field: "rank", op: "gte", value: 0 }],
							limit: 5,
							cursor: required(page.nextCursor),
						}),
					);
					pageOf(await bind("tf", "fo").query({ name: "o_rank_asc_first", limit: 3 }));
				} finally {
					io.log = undefined;
				}
				expect((await admin("SELECT * FROM probe_log")).rows).toEqual([]);
				const statements = log.map((item) => item.sql.trim());
				const forbidden =
					/^(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|COPY|GRANT|REVOKE|VACUUM|ANALYZE|REINDEX|CLUSTER|COMMENT|REFRESH|CALL|DO)\b/i;
				for (const statement of statements) expect(forbidden.test(statement)).toBe(false);
				for (const statement of statements)
					expect(/\b(INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+[^\s]+\s+SET)\b/i.test(statement)).toBe(
						false,
					);
				// Group by connection: each page is exactly one transaction on one connection.
				const byConnection = new Map<number, string[]>();
				for (const item of log) {
					const list = byConnection.get(item.conn) ?? [];
					list.push(item.sql.trim());
					byConnection.set(item.conn, list);
				}
				expect(byConnection.size).toBe(3);
				for (const list of byConnection.values()) {
					expect(/^(BEGIN|START\s+TRANSACTION)\b/i.test(required(list[0]))).toBe(true);
					expect(/^COMMIT\b/i.test(required(list.at(-1)))).toBe(true);
					expect(list.filter((sql) => /^(BEGIN|START\s+TRANSACTION)\b/i.test(sql))).toHaveLength(1);
					expect(list.filter((sql) => /^(COMMIT|ROLLBACK|END)\b/i.test(sql))).toHaveLength(1);
					const firstRead = list.findIndex((sql) => sql.includes(TABLE));
					expect(firstRead).toBeGreaterThan(0);
					expect(list.slice(0, firstRead).some((sql) => /serializable/i.test(sql))).toBe(true);
				}
			} finally {
				for (const name of probed) await admin(`DROP TRIGGER IF EXISTS probe_write ON "${name}"`);
				await admin("DROP FUNCTION IF EXISTS probe_fn()");
				await admin("DROP TABLE IF EXISTS probe_log");
			}
		}, 120_000);
	});

	// ============================================================================================
	describe("candidate budget and forward progress", () => {
		const allowedForBob = ["b01999", "b02100", "b02101", "b02102", "b02103", "b02104"];
		const allowedForCarol = allowedForBob.slice(1);
		beforeAll(async () => {
			await admin(
				`INSERT INTO ${TABLE} (tenant_id, id, version, rank, secret)
				 SELECT 'tb', 'b' || lpad(g::text, 5, '0'), '1', g, NOT (g = 1999 OR g >= 2100) FROM generate_series(0, 2104) AS g`,
			);
			await admin(
				`INSERT INTO ${tables.owner} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
				 SELECT tenant_id, id, 'user', 'bo', clock_timestamp(), 'user', 'bo' FROM ${TABLE} WHERE tenant_id = 'tb'`,
			);
			await admin(`ANALYZE ${TABLE}`);
			await addIdentity("tb", "bo");
			const tenantWide = (subject: string, role: string) => [
				{
					subject: user(subject),
					role,
					scope: { resource: { type: "tenant", id: "tb" }, appliesTo: "descendants" },
				},
			];
			await addIdentity("tb", "bob", { assignments: tenantWide("bob", "tenant_reader") });
			await addIdentity("tb", "carol", { assignments: tenantWide("carol", "late_reader") });
		}, 120_000);

		test("the bulk fixture is valid managed state for the canonical decision", async () => {
			expect([...(await oracle("tb", user("bo"), ["b00000", "b02104"]))].sort()).toEqual([
				"b00000",
				"b02104",
			]);
			expect(
				[
					...(await oracle("tb", user("bob"), ["b00000", "b01998", "b01999", "b02000", "b02100"])),
				].sort(),
			).toEqual(["b01999", "b02100"]);
			expect([...(await oracle("tb", user("carol"), ["b01999", "b02099", "b02100"]))]).toEqual([
				"b02100",
			]);
		}, 60_000);

		test("more than 2000 denied candidates before the first allowed one: empty budget-limited page, then progress", async () => {
			const facade = bind("tb", "carol");
			const page1 = await first(facade, { name: "o_rank_asc_first", limit: 10 });
			expect(page1.items).toEqual([]);
			expect(page1.completion).toBe("budget_limited");
			expect(page1.exhausted).toBe(false);
			const page2 = pageOf(
				await facade.query({
					name: "o_rank_asc_first",
					limit: 10,
					cursor: required(page1.nextCursor),
				}),
			);
			expect(ids(page2)).toEqual(allowedForCarol);
			expect(page2.completion).toBe("complete");
			expect(page2.exhausted).toBe(true);
			const walked = await walk(facade, { name: "o_rank_asc_first" }, 1);
			expect(walked.ids).toEqual(allowedForCarol);
			expect(required(walked.pages[0]).completion).toBe("budget_limited");
			expect(required(walked.pages[0]).items).toEqual([]);
		}, 120_000);

		test("candidate cap before the result limit is budget_limited with the allowed prefix", async () => {
			const facade = bind("tb", "bob");
			const page1 = await first(facade, { name: "o_rank_asc_first", limit: 10 });
			expect(ids(page1)).toEqual(["b01999"]);
			expect(page1.completion).toBe("budget_limited");
			expect(page1.exhausted).toBe(false);
			const page2 = pageOf(
				await facade.query({
					name: "o_rank_asc_first",
					limit: 10,
					cursor: required(page1.nextCursor),
				}),
			);
			expect(ids(page2)).toEqual(allowedForBob.slice(1));
			expect(page2.completion).toBe("complete");
			expect(page2.exhausted).toBe(true);
		}, 120_000);

		test("result limit and candidate cap coinciding without EOF is complete with a cursor", async () => {
			const facade = bind("tb", "bob");
			const page1 = await first(facade, { name: "o_rank_asc_first", limit: 1 });
			expect(ids(page1)).toEqual(["b01999"]);
			expect(page1.completion).toBe("complete");
			expect(page1.exhausted).toBe(false);
			const walked = await walk(facade, { name: "o_rank_asc_first" }, 1);
			expect(walked.ids).toEqual(allowedForBob);
		}, 120_000);

		test("descending walk through the same denied run reaches every allowed resource once", async () => {
			const walked = await walk(bind("tb", "bob"), { name: "o_rank_desc_last" }, [3, 100]);
			expect(walked.ids).toEqual([...allowedForBob].reverse());
		}, 120_000);
	});

	// ============================================================================================
	describe("fail-closed data faults", () => {
		test("a bigint outside the safe range in a registered integer column is unavailable, never rounded", async () => {
			await addIdentity("xbig", "xo");
			await addDocs("xbig", [row("a", { big: 1 }), row("b", { big: 3 })], "xo");
			const facade = bind("xbig", "xo");
			expect(ids(await first(facade, { name: "s_big" }))).toEqual(["a", "b"]);
			await admin(
				`UPDATE ${TABLE} SET big = 9007199254740993 WHERE tenant_id = 'xbig' AND id = 'b'`,
			);
			failure(await facade.query({ name: "s_big" }), "QUERY_UNAVAILABLE");
			await admin(
				`UPDATE ${TABLE} SET big = -9007199254740992 WHERE tenant_id = 'xbig' AND id = 'b'`,
			);
			failure(await facade.query({ name: "s_big" }), "QUERY_UNAVAILABLE");
			await admin(
				`UPDATE ${TABLE} SET big = 9007199254740991 WHERE tenant_id = 'xbig' AND id = 'b'`,
			);
			expect(ids(await first(facade, { name: "s_big" }))).toEqual(["a", "b"]);
		});

		test("source strings outside the profile (C0, DEL, over 512 units) make the page unavailable", async () => {
			const cases = [
				"bad\u0001",
				"bad\u007f",
				"tab\there",
				"x".repeat(513),
				`${"\u{1F600}".repeat(256)}x`,
			];
			for (const [index, title] of cases.entries()) {
				const tenantId = `xstr${index}`;
				await addIdentity(tenantId, "xo");
				await addDocs(
					tenantId,
					[row("a", { title: "a" }), row("b", { title }), row("c", { title: "zz" })],
					"xo",
				);
				failure(
					await bind(tenantId, "xo").query({ name: "o_title_asc_last" }),
					"QUERY_UNAVAILABLE",
				);
			}
			await addIdentity("xstr-ok", "xo");
			await addDocs(
				"xstr-ok",
				[row("a", { title: "x".repeat(512) }), row("b", { title: "\u{1F600}".repeat(256) })],
				"xo",
			);
			expect(ids(await first(bind("xstr-ok", "xo"), { name: "o_title_asc_last" }))).toEqual([
				"a",
				"b",
			]);
		});

		test("a registered type that does not match the column's storage type is unavailable", async () => {
			const mistyped = [
				definition("m_title_int", {
					column: "title",
					type: "integer",
					direction: "asc",
					nulls: "first",
				}),
				definition("m_rank_bool", {
					column: "rank",
					type: "boolean",
					direction: "asc",
					nulls: "first",
				}),
				definition("m_rank_str", {
					column: "rank",
					type: "string",
					direction: "asc",
					nulls: "first",
				}),
				definition("m_pinned_int", {
					column: "pinned",
					type: "integer",
					direction: "asc",
					nulls: "first",
				}),
				definition("m_secret_str", {
					column: "secret" as ColumnName,
					type: "string",
					direction: "asc",
					nulls: "first",
				}),
			];
			for (const query of mistyped) {
				const queries = factory({ queries: [query] });
				failure(
					await bind("tf", "fo", {}, queries).query({ name: query.name }),
					"QUERY_UNAVAILABLE",
				);
			}
		});

		test("a source row without managed sharing state aborts the whole page", async () => {
			await addIdentity("xunm", "xo");
			await addIdentity("xunm", "xw", {
				assignments: [
					{
						subject: user("xw"),
						role: "tenant_viewer",
						scope: { resource: { type: "tenant", id: "xunm" }, appliesTo: "descendants" },
					},
				],
			});
			await addDocs("xunm", [row("u1", { rank: 1 }), row("u3", { rank: 3 })], "xo");
			expect(ids(await first(bind("xunm", "xw"), { name: "o_rank_asc_last" }))).toEqual([
				"u1",
				"u3",
			]);
			await insertAppRows("xunm", [row("u2", { rank: 2 })]);
			failure(await bind("xunm", "xw").query({ name: "o_rank_asc_last" }), "QUERY_UNAVAILABLE");
		});

		test("a candidate whose ownership row vanished aborts the whole page", async () => {
			await addIdentity("xown", "xo");
			await addIdentity("xown", "xm");
			await addDocs(
				"xown",
				[row("w1", { rank: 1 }), row("w2", { rank: 2 }), row("w3", { rank: 3 })],
				"xo",
			);
			for (const id of ["w1", "w2", "w3"]) await addMember("xown", id, user("xm"), "viewer");
			expect(ids(await first(bind("xown", "xm"), { name: "o_rank_asc_last" }))).toEqual([
				"w1",
				"w2",
				"w3",
			]);
			await admin(`DELETE FROM ${tables.owner} WHERE tenant_id = 'xown' AND resource_id = 'w2'`);
			failure(await bind("xown", "xm").query({ name: "o_rank_asc_last" }), "QUERY_UNAVAILABLE");
		});

		test("a missing column or table is unavailable", async () => {
			const facade = bind("tf", "fo");
			await admin(`ALTER TABLE ${TABLE} RENAME COLUMN cat TO cat_renamed`);
			try {
				failure(
					await facade.query({
						name: "f_all",
						filters: [{ field: "cat", op: "eq", value: "red" }],
					}),
					"QUERY_UNAVAILABLE",
				);
			} finally {
				await admin(`ALTER TABLE ${TABLE} RENAME COLUMN cat_renamed TO cat`);
			}
			await admin(`ALTER TABLE ${TABLE} RENAME COLUMN rank TO rank_renamed`);
			try {
				failure(await facade.query({ name: "o_rank_asc_first" }), "QUERY_UNAVAILABLE");
			} finally {
				await admin(`ALTER TABLE ${TABLE} RENAME COLUMN rank_renamed TO rank`);
			}
			await admin(`ALTER TABLE ${TABLE} RENAME TO ${TABLE}_renamed`);
			try {
				failure(await facade.query({ name: "o_rank_asc_first" }), "QUERY_UNAVAILABLE");
			} finally {
				await admin(`ALTER TABLE ${TABLE}_renamed RENAME TO ${TABLE}`);
			}
			pageOf(await facade.query({ name: "o_rank_asc_first" }));
		});
	});

	// ============================================================================================
	describe("malformed driver output and statement failures", () => {
		/** Apply `change` to the rows of the page's first statement that reads the source table. */
		async function withCandidateRows(
			change: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
			request: QueryRequest = { name: "f_all", limit: 100 },
		) {
			let applied = false;
			io.mutate = (sql, rows) => {
				if (applied || !sql.includes(TABLE)) return undefined;
				applied = true;
				return change(rows.map((item) => ({ ...item })));
			};
			try {
				const result = await bind("tf", "fo").query(request);
				expect(applied).toBe(true);
				return result;
			} finally {
				io.mutate = undefined;
			}
		}
		const tfIds = async () => new Set((await walk(bind("tf", "fo"), { name: "f_all" }, 100)).ids);

		test("unmodified output passes through the same instrumentation", async () => {
			pageOf(await withCandidateRows((rows) => rows));
		});

		test("duplicate, out-of-order, cross-tenant, mistyped and fabricated candidates abort the page", async () => {
			const known = await tfIds();
			const idKey = (item: Record<string, unknown>) =>
				required(
					Object.keys(item).find(
						(key) => typeof item[key] === "string" && known.has(item[key] as string),
					),
					"id column",
				);
			const cases: Array<(rows: Record<string, unknown>[]) => Record<string, unknown>[]> = [
				(rows) => [...rows, required(rows.at(-1))],
				(rows) => [required(rows[0]), ...rows],
				(rows) => [...rows].reverse(),
				(rows) => [required(rows[1]), required(rows[0]), ...rows.slice(2)],
				(rows) =>
					rows.map((item, index) =>
						index === 0
							? Object.fromEntries(
									Object.entries(item).map(([key, value]) => [key, value === "tf" ? "t1" : value]),
								)
							: item,
					),
				(rows) => rows.map((item, index) => (index === 0 ? { ...item, [idKey(item)]: 42 } : item)),
				(rows) =>
					rows.map((item, index) => (index === 0 ? { ...item, [idKey(item)]: null } : item)),
				(rows) => {
					const last = required(rows.at(-1));
					return [...rows, { ...last, [idKey(last)]: "\u{10FFFD}-fabricated" }];
				},
			];
			for (const change of cases) {
				const result = await withCandidateRows(change);
				failure(result, "QUERY_UNAVAILABLE");
			}
		});

		test("a serialization failure is answered QUERY_UNAVAILABLE once, never retried", async () => {
			const log: Array<{ readonly conn: number; readonly sql: string }> = [];
			io.log = log;
			let thrown = false;
			io.afterQuery = async (sql) => {
				if (thrown || !sql.includes(TABLE)) return;
				thrown = true;
				throw Object.assign(
					new Error("could not serialize access due to read/write dependencies"),
					{
						code: "40001",
					},
				);
			};
			let outcome: { value: QueryResult; connects: number };
			try {
				outcome = await connectsDuring(() => bind("tf", "fo").query({ name: "f_all" }));
			} finally {
				io.afterQuery = undefined;
				io.log = undefined;
			}
			expect(thrown).toBe(true);
			failure(outcome.value, "QUERY_UNAVAILABLE");
			expect(outcome.connects).toBe(1);
			expect(
				log.filter((item) => /^\s*(BEGIN|START\s+TRANSACTION)\b/i.test(item.sql)),
			).toHaveLength(1);
			expect(log.some((item) => /^\s*COMMIT\b/i.test(item.sql))).toBe(false);
			pageOf(await bind("tf", "fo").query({ name: "f_all" }));
		});

		test("a statement that never settles keeps its slot and connection, then is rolled back and discarded", async () => {
			const stuck = factory();
			const facade = bind("tf", "fo", {}, stuck);
			const statements: string[] = [];
			const releases: unknown[] = [];
			const begin = deferred();
			const connection: PgPoolConnection = {
				async query(sql) {
					statements.push(sql);
					if (statements.length === 1) await begin.promise;
					return { rows: [], rowCount: null, command: sql.trim().split(/\s+/)[0] ?? "" };
				},
				release(error) {
					releases.push(error);
				},
			};
			io.hold = true;
			let result: QueryResult;
			try {
				const pending = facade.query({ name: "f_all" });
				for (let attempt = 0; attempt < 400 && io.held.length === 0; attempt++) await turn();
				io.hold = false;
				required(io.held.shift(), "pending acquisition")(connection);
				result = await pending;
			} finally {
				io.hold = false;
			}
			failure(result, "QUERY_UNAVAILABLE");
			expect(statements).toHaveLength(1);
			expect(/^\s*(BEGIN|START\s+TRANSACTION)\b/i.test(required(statements[0]))).toBe(true);
			expect(releases).toEqual([]);
			let closeError: unknown;
			try {
				await stuck.close();
			} catch (error) {
				closeError = error;
			}
			expect(closeError).toBeInstanceOf(QueryCloseError);
			// Nothing is sent on the connection while its statement is outstanding.
			expect(statements).toHaveLength(1);
			begin.resolve();
			await stuck.close();
			expect(statements.slice(1).map((sql) => sql.trim().split(/\s+/)[0]?.toUpperCase())).toEqual([
				"ROLLBACK",
			]);
			expect(releases).toHaveLength(1);
			expect(Boolean(releases[0])).toBe(true);
		}, 30_000);
	});

	describe("statement ignoring cancellation (real connection)", () => {
		test("an in-flight read that outlives the deadline keeps its slot, then is rolled back and discarded", async () => {
			const stuck = factory();
			const facade = bind("tf", "fo", {}, stuck);
			const gate = deferred();
			const log: Array<{ readonly conn: number; readonly sql: string }> = [];
			let held = false;
			io.log = log;
			const releasesBefore = io.releases.length;
			io.afterQuery = async (sql) => {
				if (held || !sql.includes(TABLE)) return;
				held = true;
				await gate.promise;
			};
			let result: QueryResult;
			try {
				result = await facade.query({ name: "f_all" });
				expect(held).toBe(true);
				failure(result, "QUERY_UNAVAILABLE");
				const conn = required(log.find((item) => item.sql.includes(TABLE))).conn;
				const sentBefore = log.filter((item) => item.conn === conn).length;
				let closeError: unknown;
				try {
					await stuck.close();
				} catch (error) {
					closeError = error;
				}
				expect(closeError).toBeInstanceOf(QueryCloseError);
				expect(log.filter((item) => item.conn === conn)).toHaveLength(sentBefore);
				expect(io.releases.length).toBe(releasesBefore);
				gate.resolve();
				await stuck.close();
				const after = log.filter((item) => item.conn === conn).slice(sentBefore);
				expect(after.map((item) => item.sql.trim().split(/\s+/)[0]?.toUpperCase())).toEqual([
					"ROLLBACK",
				]);
				expect(io.releases.length).toBe(releasesBefore + 1);
				expect(Boolean(io.releases.at(-1))).toBe(true);
			} finally {
				io.afterQuery = undefined;
				io.log = undefined;
				gate.resolve();
			}
		}, 30_000);
	});

	// ============================================================================================
	describe("deadline, capacity and close", () => {
		test("a page blocked behind a conflicting lock answers QUERY_UNAVAILABLE within its deadline, no partial page", async () => {
			const locked = factory();
			const facade = bind("tf", "fo", {}, locked);
			const blocker = await pool.connect();
			try {
				await blocker.query("BEGIN");
				await blocker.query(`LOCK TABLE ${TABLE} IN ACCESS EXCLUSIVE MODE`);
				const started = performance.now();
				const result = await facade.query({ name: "f_all" });
				const elapsed = performance.now() - started;
				failure(result, "QUERY_UNAVAILABLE");
				// Generous: the 2000 ms deadline plus scheduling slack, measured while the lock is held.
				expect(elapsed).toBeLessThan(15_000);
			} finally {
				await blocker.query("ROLLBACK");
				blocker.release();
			}
			let recovered: QueryResult | undefined;
			for (let attempt = 0; attempt < 200; attempt++) {
				recovered = await facade.query({ name: "f_all" });
				if (recovered.ok) break;
				await turn();
			}
			pageOf(required(recovered));
		}, 60_000);

		test("more than 32 concurrent pages are refused, pool acquisition counts toward the deadline, close drains", async () => {
			const capacity = factory();
			const facade = bind("tf", "fo", {}, capacity);
			const fakeStatements: string[] = [];
			const fakeReleases: unknown[] = [];
			const fake = (): PgPoolConnection => ({
				async query(sql) {
					fakeStatements.push(sql);
					throw new Error("late connection must not be used");
				},
				release(error) {
					fakeReleases.push(error);
				},
			});
			const base = io.connects;
			io.hold = true;
			const settled: boolean[] = [];
			let pending: Promise<QueryResult>[] = [];
			try {
				pending = Array.from({ length: 32 }, (_, index) => {
					settled[index] = false;
					return facade.query({ name: "f_all" }).then((result) => {
						settled[index] = true;
						return result;
					});
				});
				for (let attempt = 0; attempt < 400 && io.connects < base + 32; attempt++) await turn();
				expect(io.connects).toBe(base + 32);
				const refused = await facade.query({ name: "f_all" });
				failure(refused, "QUERY_UNAVAILABLE");
				expect(settled.every((value) => !value)).toBe(true);
				expect(io.connects).toBe(base + 32);
				for (const result of await Promise.all(pending)) failure(result, "QUERY_UNAVAILABLE");
				// Pages whose acquisition is still pending keep their slots.
				failure(await facade.query({ name: "f_all" }), "QUERY_UNAVAILABLE");
				expect(io.connects).toBe(base + 32);
				let closeError: unknown;
				try {
					await capacity.close();
				} catch (error) {
					closeError = error;
				}
				expect(closeError).toBeInstanceOf(QueryCloseError);
				const typed = closeError as QueryCloseError;
				expect(typed.code).toBe("QUERY_CLOSE_FAILED");
				expect(typed.message).toBe("Authorized query cleanup incomplete");
				expect(typed.name).toBe("QueryCloseError");
				expect((typed as { cause?: unknown }).cause).toBeUndefined();
				failure(await facade.query({ name: "f_all" }), "QUERY_UNAVAILABLE");
			} finally {
				io.hold = false;
				for (const resolve of io.held.splice(0)) resolve(fake());
			}
			await capacity.close();
			expect(fakeStatements).toEqual([]);
			expect(fakeReleases).toHaveLength(32);
			for (const released of fakeReleases) expect(Boolean(released)).toBe(true);
			await capacity.close();
			failure(await facade.query({ name: "f_all" }), "QUERY_UNAVAILABLE");
			expect(pool.ended).toBe(false);
			expect((await pool.query("SELECT 1 AS one")).rows[0]?.one).toBe(1);
			pageOf(await bind("tf", "fo").query({ name: "f_all" }));
		}, 60_000);

		test("close with nothing in flight resolves, is idempotent, and leaves the caller's pool open", async () => {
			const closable = factory();
			const facade = bind("tf", "fo", {}, closable);
			pageOf(await facade.query({ name: "f_all" }));
			const closing = closable.close();
			const again = closable.close();
			await closing;
			await again;
			await closable.close();
			failure(await facade.query({ name: "f_all" }), "QUERY_UNAVAILABLE");
			expect(pool.ended).toBe(false);
			pageOf(await bind("tf", "fo").query({ name: "f_all" }));
		});
	});

	// ============================================================================================
	test("every named-query cursor issued in this suite had the same length", () => {
		expect(cursorLengths.size).toBe(1);
	});
});

function expectConfigurationError(caught: unknown) {
	expect(caught).toBeInstanceOf(QueryConfigurationError);
	const error = caught as QueryConfigurationError;
	expect(error.name).toBe("QueryConfigurationError");
	expect(error.code).toBe("QUERY_CONFIGURATION_INVALID");
	expect(error.message).toBe("Invalid authorized query configuration");
	expect((error as { cause?: unknown }).cause).toBeUndefined();
}
