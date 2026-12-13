/**
 * Binding verifier (internal, increment 1B.1) on real PostgreSQL: lossless types (`int8`
 * generations above 2^53, text and varchar only), nondeterministic collation duplicates (also two
 * IDs that `IN` matches as a set while each is ambiguous), one statement for all facts in READ
 * ONLY page transactions, a commit in the middle of that statement (a pausing view) never combined
 * with facts read before it, writes only through the lease of the runner's own SERIALIZABLE
 * transaction on a clean checkout (never an executor, pool or caller-managed transaction),
 * `FOR SHARE` on every participating row, lock order observed through a real wait
 * (`pg_blocking_pids`, `NOWAIT` probes), serialization failures (40001) reaching the caller even
 * when the operation catches them, rollback, expired, overlapping and unawaited leases, the user
 * mapping captured once, UTF8 checks and database errors. The family catalog is the planner's
 * `catalog` option over resource schemas (`app`, `docs`) and a Sharing schema (`rolebook`) distinct
 * from the run's schema; its version 1 envelope and storage texts are written out literally,
 * independently of the planner, and the earlier `families` option and stored texts are refused.
 * Each run owns one fresh schema and drops it. The verifying tests run only with
 * `ROLEBOOK_POSTGRES_TEST_URL`; construction refusals need no database.
 */
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import pg from "pg";
import type { QueryExecutor } from "../src/directory.js";
import {
	type BindingPgPool,
	type BindingVerification,
	type BindingWriteLease,
	createMembershipBindingVerifier,
	type MembershipBindingVerifier,
	withPostgresBindingWrite,
} from "../src/membership-binding.js";
import { createMembershipSchemaInspector } from "../src/membership-inspection.js";
import { resolveTables } from "../src/tables.js";
import { POSTGRES_URL } from "./pg.js";

const S = `rbmb_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const postgres = { tables: resolveTables({ schema: S }), dialect: "postgres" as const };
/** Server-side bounds: no statement or lock wait outlives a test; cleanup is bounded too. */
const STATEMENT_TIMEOUT_MS = 5_000;
const CLEANUP_MS = 4_000;
setDefaultTimeout(20_000);

const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

let callbackCalls = 0;
/** A kit descriptor's nonphysical callback: present, never called by the capture. */
const resourceFromRow = () => {
	callbackCalls++;
	throw new Error("resourceFromRow must never be invoked");
};
/**
 * Two families in distinct resource schemas, one Sharing schema and one control profile (in
 * `app`): `project` with every default, `document` named as `"schema.table"` with a uuid resource
 * key and an explicit control schema.
 */
const PROJECT_DESCRIPTOR = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "tenant_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "rb_project",
	resourceFromRow,
};
const DOCUMENT_DESCRIPTOR = {
	resourceType: "document",
	table: "docs.document",
	tenantColumn: "tenant_id",
	idColumn: "id",
	resourceSqlType: "uuid",
	resourceVersionColumn: "version",
	sharingTablePrefix: "rb_document",
	hierarchyControl: { schema: "app" },
	resourceFromRow,
};
const FAMILY_CATALOG = {
	resourceTypes: ["project", "document"],
	descriptors: { project: PROJECT_DESCRIPTOR, document: DOCUMENT_DESCRIPTOR },
	sharingSchema: "rolebook",
};
const PROJECT =
	'{"descriptorBinding":"project|app.project|tenant_id|id|text|text|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"rolebook_control","profileId":"[\\"app\\",\\"rolebook_control\\"]","schema":"app"},"idColumn":"id","resourceSchema":"app","resourceSqlType":"text","resourceTable":"project","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":"rolebook","sharingTablePrefix":"rb_project","tenantColumn":"tenant_id","tenantSqlType":"text"}';
const DOCUMENT =
	'{"descriptorBinding":"document|docs.document|tenant_id|id|text|uuid|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"rolebook_control","profileId":"[\\"app\\",\\"rolebook_control\\"]","schema":"app"},"idColumn":"id","resourceSchema":"docs","resourceSqlType":"uuid","resourceTable":"document","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":"rolebook","sharingTablePrefix":"rb_document","tenantColumn":"tenant_id","tenantSqlType":"text"}';
const EXTENSIONS =
	'{"accessChangeDelivery":null,"approvals":null,"delegation":null,"governance":null,"policyStore":null,"protectedWrites":null,"teams":null}';
const CATALOG = `{"dialect":"postgres","extensions":${EXTENSIONS},"families":{"document":${DOCUMENT},"project":${PROJECT}},"sharingSchema":"rolebook","version":1}`;
/** The earlier, unversioned 1B.1 texts: never accepted. */
const LEGACY_PROJECT = '{"resourceTable":"project","schema":null,"tablePrefix":"rb_project"}';
const LEGACY_DOCUMENT = '{"resourceTable":"document","schema":null,"tablePrefix":"rb_document"}';
const LEGACY_CATALOG = `{"document":${LEGACY_DOCUMENT},"project":${LEGACY_PROJECT}}`;
const LEGACY_FAMILIES = [
	{ family: "project", tablePrefix: "rb_project", resourceTable: "project" },
	{ family: "document", tablePrefix: "rb_document", resourceTable: "document" },
];
/** A valid SQLite configuration, for verifiers of the other dialect. */
const SQLITE_CATALOG = {
	resourceTypes: ["project"],
	descriptors: { project: { ...PROJECT_DESCRIPTOR, table: "project" } },
};
const MEMBERSHIP = {
	mode: "membership-table",
	membership: {
		table: "workspace_member",
		tenant: "workspace_id",
		subject: "user_id",
		tenure: "tenure",
		eligibility: { column: "status", equals: "active" },
	},
	user: { incarnation: "incarnation", eligibility: { column: "banned", equals: false } },
};
const MEMBERSHIP_SOURCE = `{"dialect":"postgres","membership":{"eligibility":{"column":"status","equals":"active"},"schema":"${S}","subject":"user_id","table":"workspace_member","tenant":"workspace_id","tenure":"tenure"},"mode":"membership-table","tenantId":null,"user":{"eligibility":{"column":"banned","equals":false},"id":"id","incarnation":"incarnation","schema":"${S}","table":"user"}}`;
const SINGLE = { mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } };
const SINGLE_SOURCE = `{"dialect":"postgres","membership":null,"mode":"single","tenantId":"acme","user":{"eligibility":null,"id":"id","incarnation":"incarnation","schema":"${S}","table":"user"}}`;

let pool: pg.Pool;
const POOL_OPTIONS = {
	connectionString: POSTGRES_URL,
	application_name: S,
	options: `-c search_path=${S} -c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
	query_timeout: STATEMENT_TIMEOUT_MS + 2_000,
};

const sql = (text: string, values: unknown[] = []) => pool.query(text, values);

function verifier(
	tenancy: unknown = MEMBERSHIP,
	ledger: Record<string, string> = {},
	catalog: unknown = FAMILY_CATALOG,
) {
	return createMembershipBindingVerifier(
		{ tenancy, deploymentId: "dep", ledger: { ...LEDGER, ...ledger }, catalog },
		postgres,
	);
}

/** Membership mode: alice in w1 (tenure t1, account a1), active binding generation 7. */
async function membershipWorld() {
	await sql(`INSERT INTO rb_deployment VALUES ('dep', 'enrolled', $1, $2)`, [
		MEMBERSHIP_SOURCE,
		CATALOG,
	]);
	await sql(
		`INSERT INTO rb_family VALUES ('dep', 'project', $1, 'enrolled'), ('dep', 'document', $2, 'enrolled')`,
		[PROJECT, DOCUMENT],
	);
	await sql(`INSERT INTO "user" VALUES ('alice', false, 'a1')`);
	await sql(`INSERT INTO workspace_member VALUES ('w1', 'alice', 't1', 'active')`);
	await sql(
		`INSERT INTO rb_binding VALUES ('dep', 'w1', 'user', 'alice', 'membership-table', 7, 'active', 't1', 'a1')`,
	);
}

/** Single mode (tenant acme): alice with account a1, active binding generation 3. */
async function singleWorld() {
	await sql(`INSERT INTO rb_deployment VALUES ('dep', 'enrolled', $1, $2)`, [
		SINGLE_SOURCE,
		CATALOG,
	]);
	await sql(
		`INSERT INTO rb_family VALUES ('dep', 'project', $1, 'enrolled'), ('dep', 'document', $2, 'enrolled')`,
		[PROJECT, DOCUMENT],
	);
	await sql(`INSERT INTO "user" VALUES ('alice', false, 'a1')`);
	await sql(
		`INSERT INTO rb_binding VALUES ('dep', 'acme', 'user', 'alice', 'single', 3, 'active', NULL, 'a1')`,
	);
}

interface Session {
	readonly client: pg.PoolClient;
	readonly executor: QueryExecutor;
	readonly calls: string[];
	readonly pid: number;
}

/**
 * Run `body` on one dedicated connection. Afterwards the connection is rolled back and returned
 * within `CLEANUP_MS`, or destroyed when that fails or takes longer; nothing else is terminated.
 */
async function session<T>(body: (session: Session) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	let broken = false;
	const onError = () => {
		broken = true;
	};
	client.on("error", onError);
	const calls: string[] = [];
	try {
		const { rows } = await client.query("SELECT pg_catalog.pg_backend_pid() AS pid");
		const executor: QueryExecutor = {
			async query(text, values) {
				calls.push(text);
				return (await client.query(text, values as unknown[])) as never;
			},
		};
		return await body({ client, executor, calls, pid: rows[0].pid as number });
	} finally {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleaned = await Promise.race([
			client
				.query("ROLLBACK")
				.then(() => client.query("RESET ALL"))
				.then(
					() => true,
					() => false,
				),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), CLEANUP_MS);
			}),
		]);
		clearTimeout(timer);
		if (cleaned && !broken) client.off("error", onError);
		client.release(!cleaned || broken);
	}
}

const alice = { type: "user", id: "alice" };

function check(
	v: MembershipBindingVerifier,
	executor: QueryExecutor,
	tenantId: string,
	purpose: "read" = "read",
	subjects: readonly { type: string; id: string; expectedGeneration?: bigint }[] = [alice],
): Promise<BindingVerification> {
	return v.verify({ executor, tenantId, subjects, purpose });
}

async function reason(...args: Parameters<typeof check>) {
	const result = await check(...args);
	return result.verified ? "verified" : result.reason;
}

const poolExecutor = (): QueryExecutor => ({
	query: async (text, values) => (await pool.query(text, values as unknown[])) as never,
});

/** The SQLSTATE a competing statement meets within a short lock wait, else `undefined`. */
async function lockError(statement: string): Promise<string | undefined> {
	return session(async ({ client }) => {
		await client.query("BEGIN");
		await client.query("SET LOCAL lock_timeout = '200ms'");
		try {
			await client.query(statement);
			return undefined;
		} catch (error) {
			return (error as { code?: string }).code;
		}
	});
}

function write(
	v: MembershipBindingVerifier,
	lease: BindingWriteLease,
	tenantId: string,
	subjects: readonly { type: string; id: string; expectedGeneration?: bigint }[] = [alice],
): Promise<BindingVerification> {
	return v.verify({ lease, tenantId, subjects, purpose: "write" });
}

async function outcome(result: Promise<BindingVerification>) {
	const settled = await result;
	return settled.verified ? "verified" : settled.reason;
}

type Forward = (...args: unknown[]) => Promise<unknown>;
/** Dedicated pools made by `seamPool`, ended after the suite. */
const seams: pg.Pool[] = [];

/**
 * A dedicated real pool whose clients record each statement and may answer one themselves (through
 * the driver's own method). The runner still gets the pool's own checkouts, nothing wrapped.
 */
function seamPool(
	answer?: (forward: Forward, text: string, args: unknown[]) => Promise<unknown>,
	max = 2,
	config: pg.PoolConfig = {},
): { readonly pool: pg.Pool; readonly statements: string[] } {
	const statements: string[] = [];
	const seam = new pg.Pool({ ...POOL_OPTIONS, max, ...config });
	seam.on("error", () => {});
	seams.push(seam);
	seam.on("connect", (client) => {
		const forward = client.query.bind(client) as Forward;
		client.query = ((...args: unknown[]) => {
			const first = args[0];
			const text = typeof first === "string" ? first : (first as { text: string }).text;
			statements.push(text);
			return answer ? answer(forward, text, args) : forward(...args);
		}) as typeof client.query;
	});
	return { pool: seam, statements };
}

/** Wait (bounded) until some backend is waiting for a lock `pid` holds. */
async function blockedBy(pid: number): Promise<void> {
	const deadline = performance.now() + 3_000;
	while (performance.now() < deadline) {
		const { rows } = await sql(
			"SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE $1 = ANY (pg_catalog.pg_blocking_pids(pid))",
			[pid],
		);
		if (rows[0]?.n === 1) return;
		await Bun.sleep(10);
	}
	throw new Error("no backend was observed waiting on the blocker");
}

/**
 * Send `text` with a 50 ms client-side timeout (pg reads `query_timeout` per query; its types omit
 * it): the driver gives up and answers with its timeout error while the server keeps running it.
 */
function abandoned(client: pg.PoolClient, text: string): Promise<unknown> {
	const config: pg.QueryConfig & { readonly query_timeout: number } = { text, query_timeout: 50 };
	return client.query(config).then(
		() => undefined,
		(error: unknown) => error,
	);
}

/** Wait (bounded) until the backend `pid` has ended: its connection terminated on the server. */
async function backendGone(pid: number): Promise<void> {
	const deadline = performance.now() + 3_000;
	while (performance.now() < deadline) {
		const { rows } = await sql(
			"SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE pid = $1",
			[pid],
		);
		if (rows[0]?.n === 0) return;
		await Bun.sleep(10);
	}
	throw new Error(`backend ${pid} was not terminated`);
}

/** The server backends connected under `name` (an application_name), as the server sees them now. */
async function backends(name: string): Promise<number> {
	const { rows } = await sql(
		"SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE application_name = $1",
		[name],
	);
	return rows[0]?.n as number;
}

/** Wait (bounded) until no connection of this run is left in an open transaction. */
async function noTransactionLeft(): Promise<void> {
	const deadline = performance.now() + 3_000;
	while (performance.now() < deadline) {
		const { rows } = await sql(
			`SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
WHERE application_name = $1 AND state LIKE 'idle in transaction%'`,
			[S],
		);
		if (rows[0]?.n === 0) return;
		await Bun.sleep(10);
	}
	throw new Error("a transaction was left open");
}

/** The SQLSTATE of a `NOWAIT` probe: 55P03 when the row is locked, else `undefined`. */
const nowait = (statement: string) => lockError(statement);

/** Wait (bounded) until `pid` is sleeping in the pausing view. */
async function paused(pid: number): Promise<void> {
	const deadline = performance.now() + 3_000;
	while (performance.now() < deadline) {
		const { rows } = await sql(
			"SELECT wait_event FROM pg_catalog.pg_stat_activity WHERE pid = $1",
			[pid],
		);
		if (rows[0]?.wait_event === "PgSleep") return;
		await Bun.sleep(10);
	}
	throw new Error("the reader was not observed in the pause");
}

describe("PostgreSQL configuration (no database)", () => {
	const base = {
		tenancy: MEMBERSHIP,
		deploymentId: "dep",
		ledger: LEDGER,
		catalog: FAMILY_CATALOG,
	};
	const descriptors = (extra: Record<string, unknown>) => ({
		...base,
		catalog: { ...FAMILY_CATALOG, descriptors: { ...FAMILY_CATALOG.descriptors, ...extra } },
	});
	function refused(options: unknown, message: RegExp, context: unknown = postgres) {
		// Both constructors capture through the same code: the same refusal, before any database.
		for (const create of [createMembershipBindingVerifier, createMembershipSchemaInspector]) {
			let error: unknown;
			try {
				create(options, context as typeof postgres);
			} catch (caught) {
				error = caught;
			}
			expect((error as { code?: unknown }).code).toBe("INVALID_OPTIONS");
			expect((error as Error).message).toMatch(message);
		}
	}

	test("the earlier families option and a missing catalog are refused", () => {
		const { catalog: _, ...rest } = base;
		refused({ ...rest, families: LEGACY_FAMILIES }, /binding\.families is not a known option/);
		refused({ ...base, families: LEGACY_FAMILIES }, /binding\.families is not a known option/);
		refused(rest, /catalog must be a plain object/);
		refused({ ...base, catalog: CATALOG }, /catalog must be a plain object/);
	});

	test("the PostgreSQL subset: one explicit Sharing schema, qualified resources, resolved schemas", () => {
		const { sharingSchema: _, ...noSharing } = FAMILY_CATALOG;
		refused({ ...base, catalog: noSharing }, /catalog\.sharingSchema is required on PostgreSQL/);
		refused(
			{ ...base, catalog: { ...FAMILY_CATALOG, sharingSchema: "pg_catalog" } },
			/catalog\.sharingSchema must not be a system or temporary schema/,
		);
		refused(
			descriptors({ project: { ...PROJECT_DESCRIPTOR, table: "project" } }),
			/descriptors\.project\.table must be schema-qualified/,
		);
		refused(
			descriptors({ project: { ...PROJECT_DESCRIPTOR, table: ["information_schema", "project"] } }),
			/descriptors\.project\.table schema must not be a system or temporary schema/,
		);
		refused(
			descriptors({ project: { ...PROJECT_DESCRIPTOR, tenantSqlType: "uuid" } }),
			/tenantSqlType differs/,
		);
		refused(
			descriptors({ project: { ...PROJECT_DESCRIPTOR, hierarchyControl: { schema: "docs" } } }),
			/another hierarchy control profile/,
		);
		// Unresolved Better Auth schema: no ledger default and no explicit source schema.
		refused(base, /catalog context\.source\.user\.schema is required on PostgreSQL/, {
			tables: resolveTables(undefined),
			dialect: "postgres",
		});
		refused(
			{ ...base, ledger: { ...LEDGER, schema: "pg_toast" } },
			/catalog context\.ledger\.schema must not be a system or temporary schema/,
		);
		// Single mode with a uuid tenant type pins a canonical lowercase UUID tenant.
		const uuid = {
			...FAMILY_CATALOG,
			descriptors: {
				project: { ...PROJECT_DESCRIPTOR, tenantSqlType: "uuid" },
				document: { ...DOCUMENT_DESCRIPTOR, tenantSqlType: "uuid" },
			},
		};
		refused(
			{ ...base, tenancy: SINGLE, catalog: uuid },
			/pinned single-mode tenantId must be a canonical lowercase UUID/,
		);
		const tenantId = "0f8fad5b-d9cb-469f-a165-70867728950e";
		expect(
			createMembershipBindingVerifier(
				{ ...base, tenancy: { ...SINGLE, tenantId }, catalog: uuid },
				postgres,
			).mode,
		).toBe("single");
	});

	test("a table overlapping a source, ledger or Sharing table is refused", () => {
		refused(
			descriptors({
				project: {
					...PROJECT_DESCRIPTOR,
					table: [S, "workspace_member"],
					hierarchyControl: { schema: "app" },
				},
			}),
			/collides with the source_membership table/,
		);
		refused(
			{ ...base, ledger: { ...LEDGER, families: "workspace_member" } },
			/ledger_families table "[^"]+"\."workspace_member" collides with the source_membership table/,
		);
		refused(
			descriptors({
				project: {
					...PROJECT_DESCRIPTOR,
					table: [S, "rb_binding"],
					hierarchyControl: { schema: "app" },
				},
			}),
			/collides with the ledger_bindings table/,
		);
		refused(
			descriptors({
				project: {
					...PROJECT_DESCRIPTOR,
					table: ["rolebook", "rb_document_rolebook_owner"],
					hierarchyControl: { schema: "app" },
				},
			}),
			/collides with the sharing_owner table of document/,
		);
	});

	test("no callback runs and later changes change nothing", () => {
		const project = { ...PROJECT_DESCRIPTOR };
		const options = {
			...base,
			catalog: { ...FAMILY_CATALOG, descriptors: { ...FAMILY_CATALOG.descriptors, project } },
		};
		createMembershipBindingVerifier(options, postgres);
		createMembershipSchemaInspector(options, postgres);
		project.table = ["app", "other"];
		expect(callbackCalls).toBe(0);
	});
});

describe.skipIf(POSTGRES_URL === undefined)("binding verifier on PostgreSQL", () => {
	beforeAll(async () => {
		pool = new pg.Pool({ ...POOL_OPTIONS, max: 6 });
		// A connection lost while idle in the pool reports here: recorded by the pool, never thrown.
		pool.on("error", () => {});
		await sql(`CREATE SCHEMA "${S}"`);
		await sql(`CREATE TABLE "user" (id text NOT NULL, banned boolean, incarnation varchar(64));
CREATE TABLE workspace_member (workspace_id text, user_id text, tenure text, status text);
CREATE TABLE rb_deployment (deployment_id text, status text, source text, catalog text);
CREATE TABLE rb_family (deployment_id text, family text, storage text, status text);
CREATE TABLE rb_binding (deployment_id text, tenant_id text, subject_type text, subject_id text,
	mode text, generation bigint, state text, membership_incarnation text, user_incarnation text);
CREATE FUNCTION rb_pause() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
BEGIN PERFORM pg_catalog.pg_sleep(0.6); RETURN true; END $$;`);
	});

	afterAll(async () => {
		try {
			await Promise.all(seams.map((seam) => seam.end()));
			await sql(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
		} finally {
			await pool.end();
		}
	});

	beforeEach(async () => {
		await sql('TRUNCATE "user", workspace_member, rb_deployment, rb_family, rb_binding');
	});

	describe("evidence and types", () => {
		test("membership and single modes, one statement, no lock on a READ ONLY page", async () => {
			await membershipWorld();
			await session(async ({ client, executor, calls }) => {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
				expect(await check(verifier(), executor, "w1")).toEqual({
					verified: true,
					evidence: {
						deploymentId: "dep",
						mode: "membership-table",
						tenantId: "w1",
						subjects: [
							{
								type: "user",
								id: "alice",
								generation: 7n,
								membershipIncarnation: "t1",
								userIncarnation: "a1",
							},
						],
					},
				});
				expect(calls).toHaveLength(1);
				expect(calls[0]).not.toMatch(/FOR (SHARE|UPDATE)/);
				// Every relation is read by that one statement.
				for (const relation of [
					"rb_deployment",
					"rb_family",
					"workspace_member",
					'"user"',
					"rb_binding",
				])
					expect(calls[0]).toContain(relation);
			});
			// A plain pool read is one statement too, so one snapshot.
			expect(await reason(verifier(), poolExecutor(), "w1")).toBe("verified");
			await sql('TRUNCATE "user", workspace_member, rb_deployment, rb_family, rb_binding');
			await singleWorld();
			const single = await check(verifier(SINGLE), poolExecutor(), "acme");
			expect(single.verified && single.evidence.subjects).toEqual([
				{ type: "user", id: "alice", generation: 3n, userIncarnation: "a1" },
			]);
			expect(await reason(verifier(SINGLE), poolExecutor(), "acme2", "read", [])).toBe(
				"foreign_tenant",
			);
		});

		test("int8 generations above 2^53 stay exact; other numeric types are not generations", async () => {
			await membershipWorld();
			const v = verifier();
			for (const stored of [9_007_199_254_740_993n, 9_223_372_036_854_775_807n]) {
				await sql("UPDATE rb_binding SET generation = $1", [stored.toString()]);
				const result = await check(v, poolExecutor(), "w1");
				expect(result.verified && result.evidence.subjects[0]?.generation).toBe(stored);
				expect(
					await reason(v, poolExecutor(), "w1", "read", [
						{ ...alice, expectedGeneration: stored - 1n },
					]),
				).toBe("generation_mismatch");
			}
			await sql("UPDATE rb_binding SET generation = 7");
			for (const type of ["integer", "numeric", "text"]) {
				await sql(`ALTER TABLE rb_binding ALTER COLUMN generation TYPE ${type}`);
				expect(await reason(v, poolExecutor(), "w1")).toBe("binding_malformed");
			}
			await sql(
				"ALTER TABLE rb_binding ALTER COLUMN generation TYPE bigint USING generation::bigint",
			);
			expect(await reason(v, poolExecutor(), "w1")).toBe("verified");
		});

		test("ledger text must be declared text or varchar", async () => {
			await membershipWorld();
			const v = verifier();
			await sql("ALTER TABLE rb_binding ALTER COLUMN state TYPE varchar(16)");
			expect(await reason(v, poolExecutor(), "w1")).toBe("verified");
			await sql("ALTER TABLE rb_binding ALTER COLUMN state TYPE char(6)");
			expect(await reason(v, poolExecutor(), "w1")).toBe("binding_malformed");
			await sql("ALTER TABLE rb_binding ALTER COLUMN state TYPE text");
			await sql("ALTER TABLE rb_deployment ALTER COLUMN catalog TYPE json USING catalog::json");
			expect(await reason(v, poolExecutor(), "w1")).toBe("deployment_mismatch");
			await sql("ALTER TABLE rb_deployment ALTER COLUMN catalog TYPE text");
			await sql("ALTER TABLE rb_binding ALTER COLUMN user_incarnation TYPE name");
			expect(await reason(v, poolExecutor(), "w1")).toBe("incarnation_mismatch");
			await sql("ALTER TABLE rb_binding ALTER COLUMN user_incarnation TYPE text");
			expect(await reason(v, poolExecutor(), "w1")).toBe("verified");
		});

		test("a nondeterministic collation duplicate is never a match", async () => {
			await sql(
				`CREATE COLLATION "${S}".rb_ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
			);
			try {
				await membershipWorld();
				await sql(`ALTER TABLE rb_binding ALTER COLUMN subject_id TYPE text COLLATE "${S}".rb_ci`);
				const v = verifier();
				expect(await reason(v, poolExecutor(), "w1")).toBe("verified");
				await sql(
					`INSERT INTO rb_binding SELECT deployment_id, tenant_id, subject_type, 'ALICE', mode, 9, 'retired', 't0', user_incarnation FROM rb_binding`,
				);
				expect(await reason(v, poolExecutor(), "w1")).toBe("binding_ambiguous");
				await sql("DELETE FROM rb_binding WHERE subject_id = 'alice' COLLATE \"C\"");
				expect(await reason(v, poolExecutor(), "w1")).toBe("binding_malformed");
			} finally {
				await sql('ALTER TABLE rb_binding ALTER COLUMN subject_id TYPE text COLLATE "default"');
				await sql(`DROP COLLATION "${S}".rb_ci`);
			}
		});

		test("a database error surfaces and creates nothing; a LATIN1 client is unusable", async () => {
			await membershipWorld();
			await expect(
				check(verifier(MEMBERSHIP, { families: "rb_missing" }), poolExecutor(), "w1"),
			).rejects.toMatchObject({ code: "42P01" });
			expect((await sql("SELECT count(*)::int AS n FROM rb_binding")).rows[0].n).toBe(1);
			await session(async ({ client, executor }) => {
				await client.query("SET client_encoding TO 'LATIN1'");
				await expect(check(verifier(), executor, "w1")).rejects.toMatchObject({
					reason: "dependency_unavailable",
				});
			});
		});
	});

	describe("deployment and catalog", () => {
		const readAndWrite = async (v: MembershipBindingVerifier, tenantId = "w1") => [
			await reason(v, poolExecutor(), tenantId),
			await outcome(withPostgresBindingWrite(pool, (lease) => write(v, lease, tenantId))),
		];

		test("both modes verify the version 1 catalog, read and leased", async () => {
			await membershipWorld();
			expect(await readAndWrite(verifier())).toEqual(["verified", "verified"]);
			await sql('TRUNCATE "user", workspace_member, rb_deployment, rb_family, rb_binding');
			await singleWorld();
			expect(await readAndWrite(verifier(SINGLE), "acme")).toEqual(["verified", "verified"]);
			// Zero subjects still check the deployment and catalog.
			expect(await reason(verifier(SINGLE), poolExecutor(), "acme", "read", [])).toBe("verified");
			await sql("UPDATE rb_family SET storage = $1 WHERE family = 'project'", [LEGACY_PROJECT]);
			expect(await reason(verifier(SINGLE), poolExecutor(), "acme", "read", [])).toBe(
				"catalog_mismatch",
			);
		});

		test("equivalent spellings, order and later changes do not change the meaning", async () => {
			await membershipWorld();
			const project = { ...PROJECT_DESCRIPTOR };
			const resourceTypes = ["document", "project"];
			const options = {
				sharingSchema: "rolebook",
				descriptors: {
					document: {
						...DOCUMENT_DESCRIPTOR,
						table: ["docs", "document"],
						tenantSqlType: "text",
						sharingRevisionColumn: "rolebook_sharing_revision",
						hierarchyControl: { schema: "app", prefix: "rolebook_control" },
					},
					project,
				},
				resourceTypes,
			};
			const v = verifier(MEMBERSHIP, {}, options);
			project.table = ["app", "other"];
			resourceTypes.pop();
			options.sharingSchema = "other";
			expect(await readAndWrite(v)).toEqual(["verified", "verified"]);
			expect(callbackCalls).toBe(0);
		});

		test("the recorded catalog must be exactly the version 1 envelope", async () => {
			const v = verifier();
			const variants = [
				LEGACY_CATALOG,
				`{"document":${DOCUMENT},"project":${PROJECT}}`,
				CATALOG.replace('"version":1', '"version":2'),
				CATALOG.replace('"dialect":"postgres"', '"dialect":"sqlite"'),
				CATALOG.replace(
					'"sharingSchema":"rolebook","version"',
					'"sharingSchema":"public","version"',
				),
				CATALOG.replace('"governance":null', '"governance":{}'),
				` ${CATALOG}`,
				CATALOG.replace('"resourceSqlType":"uuid"', '"resourceSqlType":"text"'),
				CATALOG.replace(`"document":${DOCUMENT},`, `"document":${LEGACY_DOCUMENT},`),
			];
			for (const text of variants) {
				await sql('TRUNCATE "user", workspace_member, rb_deployment, rb_family, rb_binding');
				await membershipWorld();
				await sql("UPDATE rb_deployment SET catalog = $1", [text]);
				expect({ text, reasons: await readAndWrite(v) }).toEqual({
					text,
					reasons: ["deployment_mismatch", "deployment_mismatch"],
				});
			}
			// A changed physical mapping, or a partial configuration, against the recorded catalog.
			await sql('TRUNCATE "user", workspace_member, rb_deployment, rb_family, rb_binding');
			await membershipWorld();
			const moved = verifier(
				MEMBERSHIP,
				{},
				{
					...FAMILY_CATALOG,
					descriptors: {
						...FAMILY_CATALOG.descriptors,
						document: { ...DOCUMENT_DESCRIPTOR, table: "app.document" },
					},
				},
			);
			expect(await reason(moved, poolExecutor(), "w1")).toBe("deployment_mismatch");
			const partial = verifier(
				MEMBERSHIP,
				{},
				{
					...FAMILY_CATALOG,
					resourceTypes: ["project"],
					descriptors: { project: PROJECT_DESCRIPTOR },
				},
			);
			await sql("DELETE FROM rb_family WHERE family = 'document'");
			expect(await reason(partial, poolExecutor(), "w1")).toBe("deployment_mismatch");
			// An empty deployment relation is missing, before any catalog comparison.
			await sql("DELETE FROM rb_deployment");
			expect(await readAndWrite(v)).toEqual(["deployment_missing", "deployment_missing"]);
		});

		test("under the exact envelope, each family's storage must be exactly its canonical text", async () => {
			const v = verifier();
			const variants = [
				LEGACY_DOCUMENT,
				`${DOCUMENT} `,
				DOCUMENT.replace('"resourceSchema":"docs"', '"resourceSchema":"app"'),
				DOCUMENT.replace('"resourceSqlType":"uuid"', '"resourceSqlType":"text"'),
				DOCUMENT.replace('"tenantSqlType":"text"', '"tenantSqlType":"uuid"'),
				DOCUMENT.replace('"sharingSchema":"rolebook"', '"sharingSchema":null'),
				DOCUMENT.replace('"schema":"app"}', '"schema":"docs"}'),
				DOCUMENT.replace("document|docs.document|", "document|app.document|"),
				PROJECT,
			];
			for (const text of variants) {
				await sql('TRUNCATE "user", workspace_member, rb_deployment, rb_family, rb_binding');
				await membershipWorld();
				await sql("UPDATE rb_family SET storage = $1 WHERE family = 'document'", [text]);
				expect({ text, reasons: await readAndWrite(v) }).toEqual({
					text,
					reasons: ["catalog_mismatch", "catalog_mismatch"],
				});
			}
			await sql('TRUNCATE "user", workspace_member, rb_deployment, rb_family, rb_binding');
			await membershipWorld();
			await sql("UPDATE rb_family SET status = 'pending' WHERE family = 'document'");
			expect(await readAndWrite(v)).toEqual(["catalog_pending", "catalog_pending"]);
		});
	});

	describe("writes", () => {
		test("only a runner's lease: executors, pools and caller-managed transactions are refused", async () => {
			await membershipWorld();
			const v = verifier();
			const asWrite = (input: Record<string, unknown>) =>
				v.verify({ tenantId: "w1", subjects: [alice], purpose: "write", ...input } as never);
			// The reproduction of the review: a caller's SERIALIZABLE transaction with an earlier
			// savepoint, which could release the locks by rolling back to it. It never gets that far.
			await session(async ({ client, executor, calls }) => {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				await client.query("SAVEPOINT earlier");
				const before = calls.length;
				for (const input of [
					{ executor },
					{ lease: executor },
					{ lease: client },
					{ lease: pool },
					{ lease: Object.freeze(Object.create(null)) },
				])
					await expect(asWrite(input)).rejects.toBeInstanceOf(TypeError);
				expect(calls.length).toBe(before);
			});
			await expect(asWrite({ executor: poolExecutor() })).rejects.toBeInstanceOf(TypeError);
			// A lease is refused by a verifier of the other dialect, and exposes nothing.
			const sqlite = createMembershipBindingVerifier(
				{ tenancy: MEMBERSHIP, deploymentId: "dep", ledger: LEDGER, catalog: SQLITE_CATALOG },
				{ tables: resolveTables(undefined), dialect: "sqlite" },
			);
			await withPostgresBindingWrite(pool, async (lease) => {
				await expect(write(sqlite, lease, "w1")).rejects.toBeInstanceOf(TypeError);
				expect(Reflect.ownKeys(lease)).toEqual([]);
				expect(Object.getPrototypeOf(lease)).toBeNull();
			});
		});

		test("no module export gives an operation statements on its lease: only the verification runs", async () => {
			await membershipWorld();
			const v = verifier();
			// Every binding module there is (the former split write module exported the lease's query
			// primitive, which let an operation roll back to its own savepoint; it must not load).
			const modules: Record<string, unknown>[] = [];
			for (const name of ["membership-binding", "membership-binding-write", "membership-evidence"])
				try {
					modules.push(await import(`../src/${name}.js`));
				} catch {
					// Absent.
				}
			const { pool: seam, statements } = seamPool();
			const result = await withPostgresBindingWrite(seam, async (lease) => {
				for (const [name, exported] of modules.flatMap((module) => Object.entries(module))) {
					if (typeof exported !== "function" || name.endsWith("Error")) continue;
					for (const dialect of ["postgres", "sqlite"]) {
						let answer: unknown;
						try {
							answer = await (exported as (...values: unknown[]) => unknown)(lease, dialect);
						} catch {
							answer = undefined;
						}
						const query =
							typeof answer === "object" && answer !== null
								? (answer as { query?: unknown }).query
								: undefined;
						expect(typeof query).not.toBe("function");
					}
				}
				return write(v, lease, "w1");
			});
			expect(result.verified && result.evidence.subjects[0]?.generation).toBe(7n);
			await expect(import(`../src/${"membership-binding-write"}.js`)).rejects.toThrow();
			// The runner's statements and the fixed verification only.
			expect(statements.slice(0, 4)).toEqual([
				"",
				"BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE",
				"SHOW transaction_isolation",
				"SHOW transaction_read_only",
			]);
			expect(statements.filter((text) => text.includes("FOR SHARE"))).toHaveLength(5);
			expect(statements).toHaveLength(11);
			expect(statements.at(-1)).toBe("COMMIT");
			expect(statements.filter((text) => /SAVEPOINT|ROLLBACK|RELEASE/i.test(text))).toEqual([]);
		});

		test("the runner takes only a clean checkout and destroys a dirty one without committing it", async () => {
			await membershipWorld();
			const v = verifier();
			const single = new pg.Pool({ ...POOL_OPTIONS, max: 1 });
			single.on("error", () => {});
			try {
				for (const dirty of [
					// An open transaction left on a pooled client, with an uncommitted change.
					["BEGIN ISOLATION LEVEL SERIALIZABLE", "UPDATE rb_binding SET generation = 99"],
					// A failed transaction left on a pooled client.
					["BEGIN", "SELECT 1 / 0"],
				]) {
					const client = await single.connect();
					const { rows: backend } = await client.query("SELECT pg_catalog.pg_backend_pid() AS pid");
					const pid = backend[0].pid as number;
					for (const statement of dirty) await client.query(statement).catch(() => {});
					client.release();
					let ran = false;
					await expect(
						withPostgresBindingWrite(single, async (lease) => {
							ran = true;
							return write(v, lease, "w1");
						}),
					).rejects.toMatchObject({ reason: "dependency_unavailable" });
					expect(ran).toBe(false);
					expect(single.totalCount).toBe(0);
					// Not only out of the pool's count: the server ended that connection, and with it the
					// transaction, so its uncommitted change is gone and its row lock released.
					await backendGone(pid);
					expect(await lockError("UPDATE rb_binding SET state = 'reconciling'")).toBeUndefined();
					const { rows } = await sql("SELECT generation::text AS g FROM rb_binding");
					expect(rows).toEqual([{ g: "7" }]);
				}
				// A clean checkout of the same pool works.
				const result = await withPostgresBindingWrite(single, (lease) => write(v, lease, "w1"));
				expect(result.verified).toBe(true);
			} finally {
				await single.end();
			}
		});

		test("a connect wrapper with an invented status is refused before any statement", async () => {
			await membershipWorld();
			const v = verifier();
			// The reproduction of the review: each statement forwarded to pool.query (so to any idle
			// connection, in autocommit), with a transaction status the wrapper makes up.
			const forwarded: string[] = [];
			let invented = "I";
			const impostor = {
				async query(text: string, values?: unknown[]) {
					forwarded.push(text);
					if (text.startsWith("BEGIN")) invented = "T";
					if (text === "COMMIT" || text === "ROLLBACK") invented = "I";
					return pool.query(text, values);
				},
				release() {},
				getTransactionStatus: () => invented,
				on() {},
				removeListener() {},
			};
			let ran = false;
			const operation = async (lease: BindingWriteLease) => {
				ran = true;
				return write(v, lease, "w1");
			};
			// No checkout events at all: not the driver pool.
			await expect(
				withPostgresBindingWrite(
					{ connect: async () => impostor, options: pool.options } as never,
					operation,
				),
			).rejects.toThrow(/requires the trusted driver pool/);
			// The real pool's events and options, but a client that pool never handed out.
			const wrapper = {
				connect: async () => impostor,
				on: pool.on.bind(pool),
				options: pool.options,
			} as unknown as BindingPgPool;
			await expect(withPostgresBindingWrite(wrapper, operation)).rejects.toThrow(
				/requires a client checked out of the trusted pool/,
			);
			expect(forwarded).toEqual([]);
			expect(ran).toBe(false);
		});

		test("a checkout another runner holds is refused, and its holder still commits", async () => {
			await membershipWorld();
			const v = verifier();
			const { pool: seam, statements } = seamPool();
			let shared: pg.PoolClient | undefined;
			const sharing = {
				connect: async () => {
					shared ??= await seam.connect();
					return shared;
				},
				on: seam.on.bind(seam),
				options: seam.options,
			} as unknown as BindingPgPool;
			let open: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			let entered: () => void = () => {};
			const inside = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const holder = withPostgresBindingWrite(sharing, async (lease) => {
				entered();
				await gate;
				return write(v, lease, "w1");
			});
			await inside;
			const before = statements.length;
			let ran = false;
			await expect(
				withPostgresBindingWrite(sharing, async () => {
					ran = true;
				}),
			).rejects.toThrow(/requires a client checked out of the trusted pool/);
			expect(ran).toBe(false);
			expect(statements.length).toBe(before);
			open();
			expect(await outcome(holder)).toBe("verified");
			expect(statements.at(-1)).toBe("COMMIT");
		});

		test("a clean client is reused: synchronized, committed and returned idle each time", async () => {
			await membershipWorld();
			const v = verifier();
			const { pool: seam, statements } = seamPool(undefined, 1);
			let connections = 0;
			seam.on("connect", () => {
				connections++;
			});
			for (let attempt = 0; attempt < 3; attempt++) {
				statements.length = 0;
				expect(
					await outcome(withPostgresBindingWrite(seam, (lease) => write(v, lease, "w1"))),
				).toBe("verified");
				expect(statements[0]).toBe("");
				expect(statements[1]).toBe("BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE");
				expect(statements.at(-1)).toBe("COMMIT");
			}
			expect(connections).toBe(1);
			expect(seam.totalCount).toBe(1);
			expect(seam.idleCount).toBe(1);
			const client = await seam.connect();
			try {
				expect(client.getTransactionStatus()).toBe("I");
			} finally {
				client.release();
			}
		});

		test("a previous borrower's timed-out transaction is found after synchronizing, never rolled back or committed", async () => {
			await membershipWorld();
			const v = verifier();
			const { pool: seam, statements } = seamPool(undefined, 1);
			const borrower = await seam.connect();
			const timedOut = await abandoned(
				borrower,
				"BEGIN; UPDATE rb_binding SET generation = 99; SELECT pg_catalog.pg_sleep(0.5)",
			);
			expect(timedOut).toMatchObject({ message: "Query read timeout" });
			// The driver's status is the last ReadyForQuery: idle, from before that statement.
			expect(borrower.getTransactionStatus()).toBe("I");
			borrower.release();
			statements.length = 0;
			let ran = false;
			await expect(
				withPostgresBindingWrite(seam, async (lease) => {
					ran = true;
					return write(v, lease, "w1");
				}),
			).rejects.toMatchObject({ reason: "dependency_unavailable" });
			expect(ran).toBe(false);
			// Only the synchronizing query: no BEGIN on that transaction, no ROLLBACK or COMMIT of it.
			expect(statements).toEqual([""]);
			expect(seam.totalCount).toBe(0);
			const { rows } = await sql("SELECT generation::text AS g FROM rb_binding");
			expect(rows).toEqual([{ g: "7" }]);
			expect(await outcome(withPostgresBindingWrite(seam, (lease) => write(v, lease, "w1")))).toBe(
				"verified",
			);
		});

		test("a synchronization that times out or fails destroys the client", async () => {
			await membershipWorld();
			const v = verifier();
			let ran = false;
			const operation = async (lease: BindingWriteLease) => {
				ran = true;
				return write(v, lease, "w1");
			};
			// Still running when the runner checks it out: longer than the synchronization bound.
			const slow = seamPool(undefined, 1);
			const borrower = await slow.pool.connect();
			await abandoned(borrower, "SELECT pg_catalog.pg_sleep(3)");
			borrower.release();
			slow.statements.length = 0;
			const started = performance.now();
			await expect(withPostgresBindingWrite(slow.pool, operation)).rejects.toMatchObject({
				reason: "dependency_unavailable",
			});
			const waited = performance.now() - started;
			expect(waited).toBeGreaterThanOrEqual(1_900);
			expect(waited).toBeLessThan(2_900);
			expect(slow.statements).toEqual([""]);
			expect(slow.pool.totalCount).toBe(0);
			// The synchronizing query itself fails: that error, and the client is destroyed.
			const failure = new Error("synchronization failed");
			const failing = seamPool((forward, text, args) =>
				text === "" ? Promise.reject(failure) : forward(...args),
			);
			await expect(withPostgresBindingWrite(failing.pool, operation)).rejects.toBe(failure);
			expect(failing.statements).toEqual([""]);
			expect(failing.pool.totalCount).toBe(0);
			expect(ran).toBe(false);
		});

		test("a BEGIN the server did not confirm is never treated as the runner's", async () => {
			await membershipWorld();
			const v = verifier();
			// The driver answers BEGIN with another statement's completion; the status stays idle.
			const { pool: seam, statements } = seamPool((forward, text, args) =>
				text.startsWith("BEGIN") ? forward("SELECT 1") : forward(...args),
			);
			let ran = false;
			await expect(
				withPostgresBindingWrite(seam, async (lease) => {
					ran = true;
					return write(v, lease, "w1");
				}),
			).rejects.toMatchObject({ reason: "dependency_unavailable" });
			expect(ran).toBe(false);
			expect(statements).toEqual(["", "BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE"]);
			expect(seam.totalCount).toBe(0);
		});

		test("a COMMIT or ROLLBACK answered otherwise destroys the client; the original error stands", async () => {
			await membershipWorld();
			const v = verifier();
			// COMMIT answered by a rollback: never reported as committed.
			const commit = seamPool((forward, text, args) =>
				text === "COMMIT" ? forward("ROLLBACK") : forward(...args),
			);
			await expect(
				withPostgresBindingWrite(commit.pool, (lease) => write(v, lease, "w1")),
			).rejects.toMatchObject({ reason: "dependency_unavailable" });
			expect(commit.pool.totalCount).toBe(0);
			// ROLLBACK answered without rolling back, or failing: the operation's error, client destroyed.
			const thrown = new Error("operation failed");
			for (const answer of [
				() => Promise.resolve({ command: "ROLLBACK", rows: [] }),
				() => Promise.reject(new Error("rollback lost")),
			]) {
				const rollback = seamPool((forward, text, args) =>
					text === "ROLLBACK" ? answer() : forward(...args),
				);
				await expect(
					withPostgresBindingWrite(rollback.pool, async (lease) => {
						expect(await outcome(write(v, lease, "w1"))).toBe("verified");
						throw thrown;
					}),
				).rejects.toBe(thrown);
				expect(rollback.statements.at(-1)).toBe("ROLLBACK");
				expect(rollback.pool.totalCount).toBe(0);
			}
			// The destroyed connections' transactions end with them: their locks are released.
			await noTransactionLeft();
			expect(await lockError("UPDATE rb_binding SET state = 'reconciling'")).toBeUndefined();
		});

		test("a connection lost during the operation fails the attempt and is destroyed", async () => {
			await membershipWorld();
			const v = verifier();
			const { pool: seam, statements } = seamPool(undefined, 1);
			const attempt = withPostgresBindingWrite(seam, async (lease) => {
				expect(await outcome(write(v, lease, "w1"))).toBe("verified");
				const { rows } = await sql(
					`SELECT pg_catalog.pg_terminate_backend(pid) AS done FROM pg_catalog.pg_stat_activity
WHERE application_name = $1 AND state = 'idle in transaction'`,
					[S],
				);
				expect(rows).toEqual([{ done: true }]);
				await noTransactionLeft();
				// Give the driver the server's notice before returning.
				await Bun.sleep(50);
				return "done";
			});
			await expect(attempt).rejects.toMatchObject({ code: "57P01" });
			expect(statements).not.toContain("COMMIT");
			expect(seam.totalCount).toBe(0);
		});

		test("a connection failure already reported refuses the lease at once, even for a verification that reads nothing", async () => {
			await membershipWorld();
			const v = verifier();
			const { pool: seam, statements } = seamPool(undefined, 1);
			let checkout: pg.PoolClient | undefined;
			seam.on("acquire", (client) => {
				checkout = client;
			});
			let kept: BindingWriteLease | undefined;
			let reported: unknown;
			const caught: unknown[] = [];
			let before = -1;
			const settled = await withPostgresBindingWrite(seam, async (lease) => {
				kept = lease;
				expect(await outcome(write(v, lease, "w1"))).toBe("verified");
				// The server ends the runner's connection while no statement is running; the driver
				// reports it on the client. Awaited as an event, never a delay.
				const event = new Promise<unknown>((resolve) => {
					checkout?.once("error", resolve);
				});
				const { rows } = await sql(
					`SELECT pg_catalog.pg_terminate_backend(pid) AS done FROM pg_catalog.pg_stat_activity
WHERE application_name = $1 AND state = 'idle in transaction'`,
					[S],
				);
				expect(rows).toEqual([{ done: true }]);
				reported = await event;
				before = statements.length;
				// No statement runs: a refusal decided before any read (a non-user subject) and a full
				// verification are both refused with the failure the driver reported, and the
				// operation catches them.
				for (const subjects of [[{ type: "group", id: "g1" }], [alice]])
					caught.push(await write(v, lease, "w1", subjects).catch((error: unknown) => error));
				return "swallowed";
			}).then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			expect(reported).toMatchObject({ code: "57P01" });
			expect(caught).toEqual([reported, reported]);
			expect(caught[0]).toBe(reported);
			expect(caught[1]).toBe(reported);
			// The first failure, the same object, is the owner's outcome too: never a commit.
			expect(settled).toEqual({ error: reported });
			expect((settled as { error: unknown }).error).toBe(reported);
			expect(statements.length).toBe(before);
			expect(statements).not.toContain("COMMIT");
			expect(statements).not.toContain("ROLLBACK");
			expect(seam.totalCount).toBe(0);
			// After its runner ended, the lease is expired, whatever its connection reported.
			for (const subjects of [[{ type: "group", id: "g1" }], [alice]])
				await expect(write(v, kept as BindingWriteLease, "w1", subjects)).rejects.toMatchObject({
					code: "LEASE_EXPIRED",
				});
			expect(statements.length).toBe(before);
		});

		test("a failure the driver reports after the last statement's checks refuses the result at delivery", async () => {
			await membershipWorld();
			const v = verifier();
			let checkout: pg.PoolClient | undefined;
			const reported = Object.assign(new Error("connection reported lost"), { code: "08006" });
			// The facts statement's real answer, with one field that has the driver report a connection
			// failure on the client when the verifier reads it: after that statement answered and its
			// status was checked, before the result is returned. Synchronous, so no timing involved.
			const { pool: seam, statements } = seamPool(async (forward, text, args) => {
				const answer = (await forward(...args)) as pg.QueryResult;
				if (text.includes("FOR SHARE") || !text.includes("AS rb_deployment")) return answer;
				const header = answer.rows[0] as Record<string, unknown>;
				const value = header.rb_deployment;
				Object.defineProperty(header, "rb_deployment", {
					get() {
						checkout?.emit("error", reported);
						return value;
					},
				});
				return answer;
			}, 1);
			seam.on("acquire", (client) => {
				checkout = client;
			});
			let caught: unknown;
			const settled = await withPostgresBindingWrite(seam, async (lease) => {
				caught = await write(v, lease, "w1").catch((error: unknown) => error);
				return "swallowed";
			}).then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			// Never the evidence: verify itself rejects with the reported failure, and so does the owner.
			expect(caught).toBe(reported);
			expect((settled as { error?: unknown }).error).toBe(reported);
			expect(statements.filter((text) => text.includes("FOR SHARE"))).toHaveLength(5);
			expect(statements).not.toContain("COMMIT");
			expect(statements).not.toContain("ROLLBACK");
			expect(seam.totalCount).toBe(0);
			// The destroyed connection's transaction ended with it: its locks are released.
			await noTransactionLeft();
			expect(await lockError("UPDATE rb_binding SET state = 'reconciling'")).toBeUndefined();
		});

		test("a pipelining pool is refused before any listener or checkout and stays its owner's", async () => {
			await membershipWorld();
			const v = verifier();
			const name = `${S}_pipeline`;
			const made: pg.Pool[] = [];
			const make = (config: Record<string, unknown>) => {
				const made_ = new pg.Pool({ ...POOL_OPTIONS, application_name: name, max: 1, ...config });
				made_.on("error", () => {});
				made.push(made_);
				return made_;
			};
			try {
				const enabled = make({ pipeline: true });
				const unreadable = make({});
				const options = unreadable.options;
				const refused: pg.Pool[] = [
					enabled,
					// Malformed settings the driver would still read as true or false.
					make({ pipeline: "yes" }),
					make({ pipeline: 1 }),
					make({ pipeline: null }),
					make({ pipeline: 0 }),
				];
				let ran = false;
				const operation = async (lease: BindingWriteLease) => {
					ran = true;
					return write(v, lease, "w1");
				};
				const attempts = new Map<pg.Pool, number>();
				const counted = (target: pg.Pool) => {
					const connect = target.connect.bind(target) as () => Promise<pg.PoolClient>;
					attempts.set(target, 0);
					Object.defineProperty(target, "connect", {
						configurable: true,
						value: () => {
							attempts.set(target, (attempts.get(target) ?? 0) + 1);
							return connect();
						},
					});
				};
				const unpipelined = /requires a pool without pipelining/;
				for (const target of refused) {
					counted(target);
					await expect(withPostgresBindingWrite(target, operation)).rejects.toThrow(unpipelined);
				}
				// Options that cannot be read are no proof either.
				counted(unreadable);
				for (const descriptor of [
					{ value: null },
					{ value: "pipeline=false" },
					{
						get() {
							throw new Error("options unavailable");
						},
					},
				]) {
					Object.defineProperty(unreadable, "options", { configurable: true, ...descriptor });
					await expect(withPostgresBindingWrite(unreadable, operation)).rejects.toThrow(
						unpipelined,
					);
				}
				Object.defineProperty(unreadable, "options", { configurable: true, value: options });
				// Nothing of the runner reached any of them: no checkout, no listener, no connection.
				for (const target of [...refused, unreadable]) {
					expect(attempts.get(target)).toBe(0);
					expect(target.listenerCount("acquire")).toBe(0);
					expect(target.listenerCount("release")).toBe(0);
					expect(target.totalCount).toBe(0);
				}
				expect(ran).toBe(false);
				expect(await backends(name)).toBe(0);
				// The refused pool is still entirely its owner's: it checks out a pipelining client.
				const owned = (await enabled.connect()) as pg.PoolClient & { readonly pipeline: boolean };
				try {
					expect(owned.pipeline).toBe(true);
					expect((await owned.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
				} finally {
					owned.release();
				}
			} finally {
				await Promise.all(made.map((target) => target.end()));
			}
		});

		test("pipelining omitted or false: accepted, and every checkout reports it off", async () => {
			await membershipWorld();
			const v = verifier();
			for (const config of [{}, { pipeline: false }]) {
				const { pool: seam, statements } = seamPool(undefined, 1, config);
				const seen: (pg.PoolClient & { readonly pipeline?: boolean })[] = [];
				seam.on("acquire", (client) => {
					seen.push(client);
				});
				expect(seam.options.pipeline).toBe(
					"pipeline" in config ? (config.pipeline as boolean) : undefined,
				);
				expect(
					await outcome(withPostgresBindingWrite(seam, (lease) => write(v, lease, "w1"))),
				).toBe("verified");
				expect(seen.map((client) => client.pipeline)).toEqual([false]);
				expect(statements.at(-1)).toBe("COMMIT");
				expect(seam.idleCount).toBe(1);
			}
		});

		test("a checkout that pipelines although its pool does not is destroyed before any statement", async () => {
			await membershipWorld();
			const v = verifier();
			const name = `${S}_disagree`;
			/** A client class whose clients pipeline whatever the pool's options say. */
			class PipelinedClient extends pg.Client {
				constructor(config?: string | pg.ClientConfig) {
					super(typeof config === "object" ? { ...config, pipeline: true } : config);
				}
			}
			const { pool: seam, statements } = seamPool(undefined, 1, {
				application_name: name,
				Client: PipelinedClient,
			});
			const seen: (pg.PoolClient & { readonly pipeline?: boolean })[] = [];
			seam.on("acquire", (client) => {
				seen.push(client);
			});
			let ran = false;
			expect(seam.options.pipeline).toBeUndefined();
			await expect(
				withPostgresBindingWrite(seam, async (lease) => {
					ran = true;
					return write(v, lease, "w1");
				}),
			).rejects.toThrow(/requires a client without pipelining/);
			expect(ran).toBe(false);
			expect(seen.map((client) => client.pipeline)).toEqual([true]);
			// Not a single statement, not even the synchronizing one, on that checkout.
			expect(statements).toEqual([]);
			// Destroyed, never returned for reuse: out of the pool and ended on the server.
			expect(seam.totalCount).toBe(0);
			expect(seam.idleCount).toBe(0);
			const deadline = performance.now() + 3_000;
			while ((await backends(name)) !== 0 && performance.now() < deadline) await Bun.sleep(10);
			expect(await backends(name)).toBe(0);
			// The pool's one slot is free again: its owner gets a fresh client.
			const fresh = await seam.connect();
			expect(seen).toHaveLength(2);
			expect(seen[1]).not.toBe(seen[0]);
			fresh.release(true);
		});

		test("concurrent runners add one listener pair per pool and no client listener leaks", async () => {
			await membershipWorld();
			const v = verifier();
			const { pool: seam } = seamPool(undefined, 3);
			const clients: pg.Client[] = [];
			seam.on("connect", (client) => {
				clients.push(client);
			});
			const warnings: Error[] = [];
			const onWarning = (warning: Error) => {
				warnings.push(warning);
			};
			process.on("warning", onWarning);
			try {
				expect(
					await outcome(withPostgresBindingWrite(seam, (lease) => write(v, lease, "w1"))),
				).toBe("verified");
				// An idle client's listeners after one attempt: the pool's own, none of the runner's.
				const idle = clients[0]?.listenerCount("error") ?? -1;
				const results = await Promise.all(
					Array.from({ length: 24 }, () =>
						outcome(withPostgresBindingWrite(seam, (lease) => write(v, lease, "w1"))),
					),
				);
				expect(results).toEqual(Array.from({ length: 24 }, () => "verified"));
				expect(seam.listenerCount("acquire")).toBe(1);
				expect(seam.listenerCount("release")).toBe(1);
				expect(clients.length).toBeLessThanOrEqual(3);
				expect(idle).toBeGreaterThanOrEqual(0);
				for (const client of clients) expect(client.listenerCount("error")).toBe(idle);
				await Bun.sleep(0);
				expect(warnings).toEqual([]);
			} finally {
				process.off("warning", onWarning);
			}
		});

		test("a driver reporting another isolation or a read-only transaction is refused", async () => {
			await membershipWorld();
			for (const [setting, value] of [
				["transaction_isolation", "repeatable read"],
				["transaction_read_only", "on"],
			] as const) {
				const { pool: seam, statements } = seamPool((forward, text, args) =>
					text === `SHOW ${setting}`
						? Promise.resolve({ rows: [{ [setting]: value }], command: "SHOW" })
						: forward(...args),
				);
				let ran = false;
				await expect(
					withPostgresBindingWrite(seam, async () => {
						ran = true;
					}),
				).rejects.toMatchObject({ reason: "unsupported_isolation" });
				expect(ran).toBe(false);
				expect(statements.at(-1)).toBe("ROLLBACK");
			}
		});

		test("FOR SHARE holds every participating row until the runner commits", async () => {
			await membershipWorld();
			const v = verifier();
			const { pool: seam, statements } = seamPool();
			const value = await withPostgresBindingWrite(seam, async (lease) => {
				expect(await outcome(write(v, lease, "w1"))).toBe("verified");
				for (const statement of [
					"UPDATE rb_deployment SET status = 'pending'",
					"UPDATE rb_family SET status = 'pending' WHERE family = 'document'",
					"UPDATE workspace_member SET tenure = 't2'",
					`UPDATE "user" SET incarnation = 'a2'`,
					"UPDATE rb_binding SET state = 'reconciling'",
					"DELETE FROM rb_binding",
				])
					expect(await lockError(statement)).toBe("55P03");
				return "done";
			});
			expect(value).toBe("done");
			// The runner's own statements only: no savepoint, one lock statement per relation in
			// order, then the unlocked facts statement, then COMMIT.
			expect(statements.filter((text) => /SAVEPOINT|ROLLBACK/i.test(text))).toEqual([]);
			const locks = statements.filter((text) => text.includes("FOR SHARE"));
			expect(locks.map((text) => /FOR SHARE OF (\w+)/.exec(text)?.[1])).toEqual([
				"d",
				"f",
				"m",
				"u",
				"b",
			]);
			expect(statements.at(-1)).toBe("COMMIT");
			// Once the runner ends the transaction the same change proceeds.
			expect(await lockError("UPDATE rb_binding SET state = 'reconciling'")).toBeUndefined();
		});

		test("a competing commit fails the attempt with 40001, even when the operation catches it", async () => {
			await membershipWorld();
			const v = verifier();
			await session(async ({ client, pid }) => {
				await client.query("BEGIN");
				await client.query("UPDATE workspace_member SET tenure = 't2'");
				await client.query("UPDATE rb_binding SET membership_incarnation = 't2', generation = 8");
				let caught: unknown;
				const attempt = withPostgresBindingWrite(pool, async (lease) => {
					caught = await write(v, lease, "w1").catch((error: unknown) => error);
					return "swallowed";
				}).then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				);
				// The attempt's snapshot is taken; it waits on the uncommitted change, which commits.
				await blockedBy(pid);
				await client.query("COMMIT");
				const settled = await attempt;
				expect(caught).toMatchObject({ code: "40001" });
				expect(settled).toEqual({ error: caught });
			});
			// The caller retries the whole attempt with a new snapshot.
			const retried = await withPostgresBindingWrite(pool, (lease) => write(v, lease, "w1"));
			expect(retried.verified && retried.evidence.subjects[0]).toMatchObject({
				generation: 8n,
				membershipIncarnation: "t2",
			});
			expect(
				await outcome(
					withPostgresBindingWrite(pool, (lease) =>
						write(v, lease, "w1", [{ ...alice, expectedGeneration: 7n }]),
					),
				),
			).toBe("generation_mismatch");
		});

		test("an operation's failure rolls back, releases the locks and is the error reported", async () => {
			await membershipWorld();
			const v = verifier();
			const thrown = new Error("operation failed");
			const { pool: seam, statements } = seamPool();
			await expect(
				withPostgresBindingWrite(seam, async (lease) => {
					expect(await outcome(write(v, lease, "w1"))).toBe("verified");
					throw thrown;
				}),
			).rejects.toBe(thrown);
			expect(statements.at(-1)).toBe("ROLLBACK");
			expect(await lockError("UPDATE rb_binding SET state = 'reconciling'")).toBeUndefined();
		});

		test("an expired, overlapping or unawaited lease never yields evidence or a commit", async () => {
			await membershipWorld();
			const v = verifier();
			let kept: BindingWriteLease | undefined;
			await withPostgresBindingWrite(pool, async (lease) => {
				kept = lease;
			});
			await expect(write(v, kept as BindingWriteLease, "w1")).rejects.toMatchObject({
				code: "LEASE_EXPIRED",
			});
			const overlap = seamPool();
			let settled: PromiseSettledResult<BindingVerification>[] = [];
			await expect(
				withPostgresBindingWrite(overlap.pool, async (lease) => {
					settled = await Promise.allSettled([write(v, lease, "w1"), write(v, lease, "w1")]);
				}),
			).rejects.toMatchObject({ code: "LEASE_BUSY" });
			expect(settled.map((result) => result.status)).toEqual(["rejected", "rejected"]);
			expect(overlap.statements.at(-1)).toBe("ROLLBACK");
			const unawaited = seamPool();
			let late: Promise<unknown> | undefined;
			await expect(
				withPostgresBindingWrite(unawaited.pool, async (lease) => {
					late = write(v, lease, "w1").catch((error: unknown) => error);
				}),
			).rejects.toMatchObject({ code: "LEASE_UNAWAITED" });
			expect(await late).toMatchObject({ code: "LEASE_EXPIRED" });
			// The outstanding statement finished before the rollback; nothing ran after it.
			expect(unawaited.statements.at(-1)).toBe("ROLLBACK");
			expect(unawaited.statements.filter((text) => text.includes("FOR SHARE"))).toHaveLength(1);
		});

		test("a rolled back change is never seen", async () => {
			await membershipWorld();
			const v = verifier();
			await session(async ({ client }) => {
				await client.query("BEGIN");
				await client.query("UPDATE rb_binding SET state = 'retired'");
				expect(await reason(v, poolExecutor(), "w1")).toBe("verified");
				await client.query("ROLLBACK");
			});
			expect(await reason(v, poolExecutor(), "w1")).toBe("verified");
		});
	});

	describe("lock order", () => {
		/** Bob joins w1 (membership mode) or acme (single mode) beside alice. */
		async function addBob(tenant: string, mode: "membership-table" | "single") {
			await sql(`INSERT INTO "user" VALUES ('bob', false, 'b1')`);
			if (mode === "membership-table")
				await sql(`INSERT INTO workspace_member VALUES ('w1', 'bob', 'tb', 'active')`);
			await sql(
				`INSERT INTO rb_binding VALUES ('dep', $1, 'user', 'bob', $2, 2, 'active', $3, 'b1')`,
				[tenant, mode, mode === "single" ? null : "tb"],
			);
		}

		/**
		 * A blocker holds `blocked` FOR UPDATE. The attempt (subjects in reverse byte order) must be
		 * observed waiting on it, with every `held` row already locked and every `free` row not yet.
		 */
		async function waitsInOrder(
			v: MembershipBindingVerifier,
			tenantId: string,
			blocked: string,
			held: readonly string[],
			free: readonly string[],
		) {
			await session(async ({ client, pid }) => {
				await client.query("BEGIN");
				await client.query(blocked);
				const attempt = withPostgresBindingWrite(pool, (lease) =>
					write(v, lease, tenantId, [{ type: "user", id: "bob" }, alice]),
				).then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				);
				try {
					await blockedBy(pid);
					for (const statement of held) expect(await nowait(statement)).toBe("55P03");
					for (const statement of free) expect(await nowait(statement)).toBeUndefined();
				} finally {
					// The blocker is released first, so the attempt always completes.
					await client.query("ROLLBACK");
				}
				const settled = await attempt;
				if ("error" in settled) throw settled.error;
				expect(settled.value.verified && settled.value.evidence.subjects.map((s) => s.id)).toEqual([
					"bob",
					"alice",
				]);
			});
		}

		test("membership mode: deployment, families, then memberships in byte order, before users and bindings", async () => {
			await membershipWorld();
			await addBob("w1", "membership-table");
			await waitsInOrder(
				verifier(),
				"w1",
				"SELECT 1 FROM workspace_member WHERE user_id = 'bob' FOR UPDATE",
				[
					"SELECT 1 FROM rb_deployment FOR UPDATE NOWAIT",
					"SELECT 1 FROM rb_family WHERE family = 'project' FOR UPDATE NOWAIT",
					"SELECT 1 FROM workspace_member WHERE user_id = 'alice' FOR UPDATE NOWAIT",
				],
				[`SELECT 1 FROM "user" FOR UPDATE NOWAIT`, "SELECT 1 FROM rb_binding FOR UPDATE NOWAIT"],
			);
		});

		test("membership mode: users before bindings", async () => {
			await membershipWorld();
			await addBob("w1", "membership-table");
			await waitsInOrder(
				verifier(),
				"w1",
				`SELECT 1 FROM "user" WHERE id = 'bob' FOR UPDATE`,
				[
					"SELECT 1 FROM workspace_member FOR UPDATE NOWAIT",
					`SELECT 1 FROM "user" WHERE id = 'alice' FOR UPDATE NOWAIT`,
				],
				["SELECT 1 FROM rb_binding FOR UPDATE NOWAIT"],
			);
		});

		test("single mode: deployment, families, then users in byte order, before bindings", async () => {
			await singleWorld();
			await addBob("acme", "single");
			await waitsInOrder(
				verifier(SINGLE),
				"acme",
				`SELECT 1 FROM "user" WHERE id = 'bob' FOR UPDATE`,
				[
					"SELECT 1 FROM rb_deployment FOR UPDATE NOWAIT",
					"SELECT 1 FROM rb_family FOR UPDATE NOWAIT",
					`SELECT 1 FROM "user" WHERE id = 'alice' FOR UPDATE NOWAIT`,
				],
				["SELECT 1 FROM rb_binding FOR UPDATE NOWAIT"],
			);
		});
	});

	describe("keys and limits", () => {
		test("two individually ambiguous IDs that IN returns as a matching set still refuse", async () => {
			await sql(
				`CREATE COLLATION "${S}".rb_ci2 (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
			);
			try {
				await membershipWorld();
				await sql(`INSERT INTO "user" VALUES ('ALICE', false, 'a1')`);
				await sql(`INSERT INTO workspace_member VALUES ('w1', 'ALICE', 't1', 'active')`);
				await sql(
					`INSERT INTO rb_binding VALUES ('dep', 'w1', 'user', 'ALICE', 'membership-table', 7, 'active', 't1', 'a1')`,
				);
				const v = verifier();
				const both = [alice, { type: "user", id: "ALICE" }];
				expect(await reason(v, poolExecutor(), "w1", "read", both)).toBe("verified");
				await sql(`ALTER TABLE rb_binding ALTER COLUMN subject_id TYPE text COLLATE "${S}".rb_ci2`);
				// IN finds exactly the two rows for the two IDs, yet each ID matches both.
				const { rows } = await sql(
					"SELECT count(*)::int AS n FROM rb_binding WHERE subject_id IN ('alice', 'ALICE')",
				);
				expect(rows[0].n).toBe(2);
				expect(await reason(v, poolExecutor(), "w1", "read", both)).toBe("binding_ambiguous");
				expect(
					await outcome(withPostgresBindingWrite(pool, (lease) => write(v, lease, "w1", both))),
				).toBe("binding_ambiguous");
			} finally {
				await sql('ALTER TABLE rb_binding ALTER COLUMN subject_id TYPE text COLLATE "default"');
				await sql(`DROP COLLATION "${S}".rb_ci2`);
			}
		});

		test("64 subjects verify in one write attempt; a stale last generation refuses", async () => {
			await membershipWorld();
			const ids = Array.from({ length: 64 }, (_, index) => `u${String(index).padStart(2, "0")}`);
			await sql(
				`INSERT INTO "user" SELECT id, false, 'a-' || id FROM unnest($1::text[]) AS id;
`.trim(),
				[ids],
			);
			await sql(
				"INSERT INTO workspace_member SELECT 'w1', id, 't-' || id, 'active' FROM unnest($1::text[]) AS id",
				[ids],
			);
			await sql(
				`INSERT INTO rb_binding SELECT 'dep', 'w1', 'user', id, 'membership-table', n, 'active', 't-' || id, 'a-' || id
FROM unnest($1::text[]) WITH ORDINALITY AS t(id, n)`,
				[ids],
			);
			const v = verifier();
			const subjects = ids.map((id, index) => ({
				type: "user",
				id,
				expectedGeneration: BigInt(index + 1),
			}));
			const all = await withPostgresBindingWrite(pool, (lease) => write(v, lease, "w1", subjects));
			expect(all.verified && all.evidence.subjects.map((subject) => subject.generation)).toEqual(
				subjects.map((subject) => subject.expectedGeneration),
			);
			const stale = subjects.map((subject, index) =>
				index === 63 ? { ...subject, expectedGeneration: 63n } : subject,
			);
			expect(
				await outcome(withPostgresBindingWrite(pool, (lease) => write(v, lease, "w1", stale))),
			).toBe("generation_mismatch");
		});

		test("the Better Auth schema is captured once, for the source and the ledger default", async () => {
			await membershipWorld();
			const tables = { ...resolveTables({ schema: S }) };
			const v = createMembershipBindingVerifier(
				{ tenancy: MEMBERSHIP, deploymentId: "dep", ledger: LEDGER, catalog: FAMILY_CATALOG },
				{ tables, dialect: "postgres" },
			);
			(tables as { schema: string }).schema = "public";
			expect(await reason(v, poolExecutor(), "w1")).toBe("verified");
			expect(await outcome(withPostgresBindingWrite(pool, (lease) => write(v, lease, "w1")))).toBe(
				"verified",
			);
		});
	});

	describe("one snapshot", () => {
		// A test-only view that pauses each binding row read; dropped before other suites alter columns.
		beforeAll(() =>
			sql("CREATE VIEW rb_binding_paused AS SELECT * FROM rb_binding WHERE rb_pause()"),
		);
		afterAll(() => sql("DROP VIEW rb_binding_paused"));

		/**
		 * The reader's statement reads the source, then pauses in the binding view while the writer
		 * commits a swap of both facts. A per-fact snapshot would combine the old source with the new
		 * binding: in each direction below that pair matches.
		 */
		async function commitDuringRead(
			v: MembershipBindingVerifier,
			tenantId: string,
			swap: string,
		): Promise<BindingVerification> {
			return session(async ({ executor, pid }) => {
				const reading = check(v, executor, tenantId).then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				);
				await paused(pid);
				await sql(`BEGIN; ${swap}; COMMIT;`);
				const outcome = await reading;
				if ("error" in outcome) throw outcome.error;
				return outcome.value;
			});
		}

		test("membership mode: a commit during the statement is never combined with earlier facts", async () => {
			const v = verifier(MEMBERSHIP, { bindings: "rb_binding_paused" });
			const states = [
				["t1", "t2"],
				["t2", "t1"],
			] as const;
			for (const [source, binding] of states) {
				await sql('TRUNCATE "user", workspace_member, rb_deployment, rb_family, rb_binding');
				await membershipWorld();
				await sql("UPDATE workspace_member SET tenure = $1", [source]);
				await sql("UPDATE rb_binding SET membership_incarnation = $1", [binding]);
				const during = await commitDuringRead(
					v,
					"w1",
					`UPDATE workspace_member SET tenure = '${binding}'; UPDATE rb_binding SET membership_incarnation = '${source}'`,
				);
				expect(during).toEqual({ verified: false, reason: "incarnation_mismatch" });
				expect(await reason(v, poolExecutor(), "w1")).toBe("incarnation_mismatch");
			}
		});

		test("single mode: the same swap of the account incarnation", async () => {
			await singleWorld();
			await sql("UPDATE rb_binding SET user_incarnation = 'a2'");
			const v = verifier(SINGLE, { bindings: "rb_binding_paused" });
			const during = await commitDuringRead(
				v,
				"acme",
				`UPDATE "user" SET incarnation = 'a2'; UPDATE rb_binding SET user_incarnation = 'a1'`,
			);
			expect(during).toEqual({ verified: false, reason: "incarnation_mismatch" });
		});

		test("valid states: the statement keeps the old pair; a fresh read sees the new one", async () => {
			await membershipWorld();
			const v = verifier(MEMBERSHIP, { bindings: "rb_binding_paused" });
			const during = await commitDuringRead(
				v,
				"w1",
				"UPDATE workspace_member SET tenure = 't2'; UPDATE rb_binding SET membership_incarnation = 't2', generation = 8",
			);
			expect(during.verified && during.evidence.subjects[0]).toMatchObject({
				generation: 7n,
				membershipIncarnation: "t1",
			});
			const fresh = await check(v, poolExecutor(), "w1");
			expect(fresh.verified && fresh.evidence.subjects[0]).toMatchObject({
				generation: 8n,
				membershipIncarnation: "t2",
			});
		});

		test("a page transaction keeps one snapshot across verifications", async () => {
			await membershipWorld();
			const v = verifier();
			await session(async ({ client, executor }) => {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
				expect(await reason(v, executor, "w1")).toBe("verified");
				await sql("BEGIN; UPDATE workspace_member SET tenure = 't2'; COMMIT;");
				expect(await reason(v, executor, "w1")).toBe("verified");
				await client.query("COMMIT");
				expect(await reason(v, executor, "w1")).toBe("incarnation_mismatch");
			});
		});
	});
});
