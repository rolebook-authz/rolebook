import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
/**
 * Schema inspection (internal, increment 1B.2a) on real PostgreSQL 17 and 18: compatible fixtures
 * in both tenancy modes (text, varchar and native uuid identifiers, a reversed membership key with
 * INCLUDE), one property varied at a time (relation kind, persistence, partitions, inheritance in
 * either direction, rules, row security, ledger triggers, columns, native types, generated,
 * identity and defaulted columns, nullability including NOT VALID on 18, collations, exact keys,
 * operator classes, deferrable and partial and expression keys), privileges under restricted
 * roles (each privilege on its own, and the real `LOCK` and `ctid`-ordered `FOR SHARE` statements),
 * UTF8 encodings, renamed relations, drift between inspections, configuration errors and the
 * owned rollback-only transaction (statement order, nothing left behind, no locks held after).
 *
 * Each fixture owns one fresh schema, dropped afterwards; restricted roles are scratch roles made
 * by the setup role (`ROLEBOOK_POSTGRES_SETUP_URL`) and dropped afterwards. Every assertion runs as
 * the test role or a scratch role granted to it. Runs only with `ROLEBOOK_POSTGRES_TEST_URL`.
 */
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import pg from "pg";
import type { QueryExecutor } from "../src/directory.js";
import { RolebookConfigurationError } from "../src/errors.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import { createMembershipEvidenceReader } from "../src/membership-evidence.js";
import { createMembershipSchemaInspector } from "../src/membership-inspection.js";
import { resolveTables } from "../src/tables.js";
import { createScratchRole, SETUP_CAPS } from "./pg-setup.js";
import { POSTGRES_URL } from "./pg.js";

setDefaultTimeout(30_000);
const STATEMENT_TIMEOUT_MS = 5_000;

const id = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };
/**
 * The planner's catalog option: one family whose resource (`app`) and Sharing (`rolebook`)
 * schemas are distinct from each run's schema, planned once at construction.
 */
const CATALOG = {
	resourceTypes: ["project"],
	descriptors: {
		project: {
			resourceType: "project",
			table: ["app", "projects"],
			tenantColumn: "tenant_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "rb_project",
		},
	},
	sharingSchema: "rolebook",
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
const SINGLE = { mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } };

const USER = `CREATE TABLE "user" (id text PRIMARY KEY, name text, banned boolean, incarnation text)`;
/** The membership key in reversed column order, with INCLUDE and an unrelated column. */
const MEMBER = `CREATE TABLE workspace_member (workspace_id text NOT NULL, user_id text NOT NULL, tenure text, status text, note text, UNIQUE (user_id, workspace_id) INCLUDE (tenure))`;
const DEPLOYMENT = `CREATE TABLE rb_deployment (deployment_id text COLLATE "C" PRIMARY KEY, status text COLLATE "C" NOT NULL, source text COLLATE "C" NOT NULL, catalog text COLLATE "C" NOT NULL)`;
const FAMILY = `CREATE TABLE rb_family (deployment_id text COLLATE "C" NOT NULL, family text COLLATE "C" NOT NULL, storage text COLLATE "C" NOT NULL, status text COLLATE "C" NOT NULL, PRIMARY KEY (deployment_id, family))`;
const BINDING = `CREATE TABLE rb_binding (deployment_id text COLLATE "C" NOT NULL, tenant_id text COLLATE "C" NOT NULL, subject_type text COLLATE "C" NOT NULL, subject_id text COLLATE "C" NOT NULL, mode text COLLATE "C" NOT NULL, generation bigint NOT NULL, state text COLLATE "C" NOT NULL, membership_incarnation text COLLATE "C", user_incarnation text COLLATE "C", PRIMARY KEY (deployment_id, tenant_id, subject_type, subject_id))`;

type Tables = { user: string; member: string; deployment: string; family: string; binding: string };
const BASE: Tables = {
	user: USER,
	member: MEMBER,
	deployment: DEPLOYMENT,
	family: FAMILY,
	binding: BINDING,
};

let admin: pg.Pool;
let version = 0;
const pools: pg.Pool[] = [];
const schemas: string[] = [];
const roles: { readonly name: string; drop(owner: pg.Pool): Promise<void> }[] = [];

function poolFor(schema: string, settings: string[] = []): pg.Pool {
	const pool = new pg.Pool({
		connectionString: POSTGRES_URL,
		max: 2,
		// Many small fixtures: idle connections are closed at once, never accumulated.
		idleTimeoutMillis: 1,
		options: [
			`-c search_path=${schema}`,
			`-c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
			"-c lock_timeout=2000",
			...settings,
		].join(" "),
	});
	pool.on("error", () => {});
	pools.push(pool);
	return pool;
}

/** A fresh schema with the compatible fixture, each table replaceable, then `extra` statements. */
async function world(replace: Partial<Tables> = {}, extra: readonly string[] = []) {
	const schema = `rbinsp_${id()}`;
	schemas.push(schema);
	await admin.query(`CREATE SCHEMA "${schema}"`);
	const client = await admin.connect();
	try {
		await client.query(`SET search_path = "${schema}"`);
		const tables = { ...BASE, ...replace };
		for (const sql of [
			tables.user,
			tables.member,
			tables.deployment,
			tables.family,
			tables.binding,
			...extra,
		])
			if (sql !== "") await client.query(sql);
	} finally {
		await client.query("RESET search_path").catch(() => {});
		client.release();
	}
	return { schema, pool: poolFor(schema) };
}

function inspector(
	schema: string,
	tenancy: unknown = MEMBERSHIP,
	ledger: Record<string, string> = {},
) {
	return createMembershipSchemaInspector(
		{ tenancy, deploymentId: "dep", ledger: { ...LEDGER, ...ledger }, catalog: CATALOG },
		{ tables: resolveTables({ schema }), dialect: "postgres" },
	);
}

/**
 * Tables, columns, constraints, indexes, triggers and rules of `schema`, its row counts and locks.
 * Only client backends' locks count: autovacuum may lock a fixture table between two snapshots.
 */
async function fingerprint(schema: string): Promise<string> {
	const { rows } = await admin.query(
		`SELECT 'r:' || c.relname || ':' || c.relkind::text AS item FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1
UNION ALL SELECT 'a:' || c.relname || '.' || a.attname || ':' || a.atttypid::regtype::text || ':' || a.attnotnull::text FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL SELECT 'c:' || conname || ':' || pg_get_constraintdef(co.oid) FROM pg_constraint co JOIN pg_namespace n ON n.oid = co.connamespace WHERE n.nspname = $1
UNION ALL SELECT 't:' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal
ORDER BY 1`,
		[schema],
	);
	const counts = await admin
		.query(
			`SELECT (SELECT count(*) FROM "${schema}"."user")::text || '/' || (SELECT pg_catalog.count(*) FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity s ON s.pid = l.pid AND s.backend_type = 'client backend' JOIN pg_catalog.pg_class c ON c.oid = l.relation JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1)::text AS n`,
			[schema],
		)
		.catch(() => ({ rows: [{ n: "-" }] }));
	return `${rows.map((row) => row.item).join("\n")}\n#${counts.rows[0]?.n}`;
}

async function reason(
	fixture: { schema: string; pool: pg.Pool },
	inspection = inspector(fixture.schema),
	pool: pg.Pool = fixture.pool,
) {
	const before = await fingerprint(fixture.schema);
	const result = await inspection.inspect(pool as unknown as BindingPgPool);
	// Whatever the outcome: rolled back, nothing left behind or still locked.
	expect(await fingerprint(fixture.schema)).toBe(before);
	return result.compatible
		? "compatible"
		: `${result.relation}:${result.reason}${result.column === undefined ? "" : `:${result.column}`}`;
}

const describePg = POSTGRES_URL === undefined ? describe.skip : describe;

beforeAll(async () => {
	if (POSTGRES_URL === undefined) return;
	admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 });
	const { rows } = await admin.query("SELECT current_setting('server_version_num')::int AS v");
	version = rows[0].v;
});

afterAll(async () => {
	if (POSTGRES_URL === undefined) return;
	for (const pool of pools) await pool.end().catch(() => {});
	for (const role of roles) await role.drop(admin).catch(() => {});
	for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	await admin.end();
});

describePg("compatible fixtures", () => {
	test("both modes; text, varchar and native uuid identifiers", async () => {
		expect(await reason(await world())).toBe("compatible");
		const single = await world({ member: "" });
		expect(await reason(single, inspector(single.schema, SINGLE))).toBe("compatible");
		expect(
			await reason(
				await world({
					user: `CREATE TABLE "user" (id varchar(64) PRIMARY KEY, banned boolean, incarnation varchar(80))`,
					member: `CREATE TABLE workspace_member (workspace_id uuid NOT NULL, user_id varchar(64) NOT NULL, tenure varchar, status varchar(10), UNIQUE (workspace_id, user_id))`,
				}),
			),
		).toBe("compatible");
		expect(
			await reason(
				await world({
					user: `CREATE TABLE "user" (id uuid PRIMARY KEY, banned boolean, incarnation text)`,
					member: `CREATE TABLE workspace_member (workspace_id uuid NOT NULL, user_id uuid NOT NULL, tenure text, status text, UNIQUE (user_id, workspace_id))`,
				}),
			),
		).toBe("compatible");
	});

	test("the result is frozen data; the inspector holds nothing else", async () => {
		const fixture = await world();
		const inspection = inspector(fixture.schema);
		expect(Object.keys(inspection).sort()).toEqual(["dialect", "inspect", "mode"]);
		const result = await inspection.inspect(fixture.pool as unknown as BindingPgPool);
		expect(result).toEqual({ compatible: true });
		expect(Object.isFrozen(result)).toBe(true);
	});

	test("one owned SERIALIZABLE transaction: locks first, in order, then rolled back", async () => {
		const fixture = await world();
		const statements: string[] = [];
		const pool = poolFor(fixture.schema);
		pool.on("connect", (client) => {
			const forward = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
			client.query = ((...args: unknown[]) => {
				const first = args[0];
				statements.push(typeof first === "string" ? first : (first as { text: string }).text);
				return forward(...args);
			}) as typeof client.query;
		});
		expect(await reason(fixture, inspector(fixture.schema), pool)).toBe("compatible");
		const s = `"${fixture.schema}"`;
		expect(statements.slice(0, 9)).toEqual([
			"",
			"BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE",
			"SHOW transaction_isolation",
			"SHOW transaction_read_only",
			`LOCK TABLE ONLY ${s}."rb_deployment" IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${s}."rb_family" IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${s}."workspace_member" IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${s}."user" IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${s}."rb_binding" IN ACCESS SHARE MODE`,
		]);
		expect(statements.at(-1)).toBe("ROLLBACK");
		expect(statements).not.toContain("COMMIT");
		const probes = statements.filter((sql) => sql.includes("FOR SHARE OF"));
		expect(probes).toHaveLength(5);
		for (const probe of probes) {
			expect(probe).toContain("WHERE false AND ");
			expect(probe).toMatch(/\.ctid\nLIMIT 1 FOR SHARE OF [dfmub]$/);
		}
		// The probes come last, after every catalog check.
		expect(statements.indexOf(probes[0] as string)).toBe(statements.length - 6);
		// Returned to the pool idle; usable again.
		expect(await reason(fixture, inspector(fixture.schema), pool)).toBe("compatible");
	});

	test("a nullable staged source is compatible; the reader still refuses its incomplete rows", async () => {
		const fixture = await world();
		await admin.query(
			`INSERT INTO "${fixture.schema}"."user" VALUES ('alice', NULL, false, NULL), ('bob', NULL, NULL, 'b1');
			 INSERT INTO "${fixture.schema}".workspace_member VALUES ('w1', 'alice', 't1', 'active', NULL), ('w1', 'bob', NULL, NULL, NULL)`,
		);
		expect(await reason(fixture)).toBe("compatible");
		const executor: QueryExecutor = {
			query: async (sql, values) => (await fixture.pool.query(sql, values as unknown[])) as never,
		};
		const reader = createMembershipEvidenceReader(MEMBERSHIP, {
			tables: resolveTables({ schema: fixture.schema }),
			dialect: "postgres",
		});
		for (const userId of ["alice", "bob"])
			expect(
				await reader.readEvidence({ executor, tenantId: "w1", userId, purpose: "read" }),
			).toBeUndefined();
	});

	test("extra independent indexes and an emptied inheritance history are compatible", async () => {
		const fixture = await world({}, [
			`CREATE INDEX extra_status ON rb_deployment (status)`,
			`CREATE UNIQUE INDEX extra_wide ON rb_binding (deployment_id, tenant_id, subject_type, subject_id, mode)`,
			`CREATE UNIQUE INDEX extra_lower ON "user" (lower(id))`,
			// relhassubclass may stay set after the child is gone: actual inheritance decides.
			`CREATE TABLE rb_family_child () INHERITS (rb_family)`,
			`DROP TABLE rb_family_child`,
		]);
		expect(await reason(fixture)).toBe("compatible");
	});
});

describePg("relations", () => {
	test("missing relations and schemas", async () => {
		expect(await reason(await world({ deployment: "" }))).toBe("deployment:relation_missing");
		expect(await reason(await world({ member: "" }))).toBe("membership:relation_missing");
		expect(await reason(await world({ binding: "" }))).toBe("bindings:relation_missing");
		const fixture = await world();
		expect(
			await reason(fixture, inspector(fixture.schema, MEMBERSHIP, { schema: `missing_${id()}` })),
		).toBe("deployment:relation_missing");
	});

	test("ordinary permanent standalone tables only", async () => {
		const view = await world({ user: "" }, [
			`CREATE TABLE app_user (id text PRIMARY KEY, banned boolean, incarnation text)`,
			`CREATE VIEW "user" AS SELECT * FROM app_user`,
		]);
		expect(await reason(view)).toBe("user:relation_kind");
		const materialized = await world({ user: "" }, [
			`CREATE MATERIALIZED VIEW "user" AS SELECT 'a'::text AS id, false AS banned, 'x'::text AS incarnation`,
			`CREATE UNIQUE INDEX ON "user" (id)`,
		]);
		expect(await reason(materialized)).toBe("user:relation_kind");
		expect(
			await reason(
				await world({ deployment: DEPLOYMENT.replace("CREATE TABLE", "CREATE UNLOGGED TABLE") }),
			),
		).toBe("deployment:relation_kind");
		expect(
			await reason(
				await world({
					member: `CREATE TABLE workspace_member (workspace_id text NOT NULL, user_id text NOT NULL, tenure text, status text, UNIQUE (workspace_id, user_id)) PARTITION BY LIST (workspace_id)`,
				}),
			),
		).toBe("membership:relation_kind");
		expect(
			await reason(
				await world({ member: "" }, [
					`CREATE TABLE member_all (workspace_id text NOT NULL, user_id text NOT NULL, tenure text, status text, UNIQUE (workspace_id, user_id)) PARTITION BY LIST (workspace_id)`,
					`CREATE TABLE workspace_member PARTITION OF member_all FOR VALUES IN ('w1')`,
				]),
			),
		).toBe("membership:relation_kind");
	});

	test("inheritance in either direction, rules, row security and ledger triggers", async () => {
		expect(
			await reason(await world({}, [`CREATE TABLE rb_binding_child () INHERITS (rb_binding)`])),
		).toBe("bindings:relation_inheritance");
		expect(
			await reason(
				await world({ user: "" }, [
					`CREATE TABLE person (id text PRIMARY KEY, banned boolean, incarnation text)`,
					`CREATE TABLE "user" (PRIMARY KEY (id)) INHERITS (person)`,
				]),
			),
		).toBe("user:relation_inheritance");
		expect(
			await reason(
				await world({}, [
					`CREATE RULE no_delete AS ON DELETE TO workspace_member DO INSTEAD NOTHING`,
				]),
			),
		).toBe("membership:relation_rules");
		expect(await reason(await world({}, [`ALTER TABLE "user" ENABLE ROW LEVEL SECURITY`]))).toBe(
			"user:relation_security",
		);
		expect(await reason(await world({}, [`ALTER TABLE rb_family FORCE ROW LEVEL SECURITY`]))).toBe(
			"families:relation_security",
		);
		const trigger = [
			`CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$`,
		];
		expect(
			await reason(
				await world({}, [
					...trigger,
					`CREATE TRIGGER touch BEFORE INSERT ON rb_deployment FOR EACH ROW EXECUTE FUNCTION touch()`,
				]),
			),
		).toBe("deployment:trigger_present");
		expect(
			await reason(
				await world({}, [
					...trigger,
					`CREATE TRIGGER touch BEFORE INSERT ON "user" FOR EACH ROW EXECUTE FUNCTION touch()`,
				]),
			),
		).toBe("compatible");
	});

	test("renamed relations and repeat inspection after drift", async () => {
		const fixture = await world();
		const inspection = inspector(fixture.schema);
		expect(await reason(fixture, inspection)).toBe("compatible");
		await admin.query(`ALTER TABLE "${fixture.schema}".rb_binding RENAME TO tenancy_bindings`);
		expect(await reason(fixture, inspection)).toBe("bindings:relation_missing");
		expect(
			await reason(
				fixture,
				inspector(fixture.schema, MEMBERSHIP, { bindings: "tenancy_bindings" }),
			),
		).toBe("compatible");
		const { rows } = await admin.query(
			"SELECT conname::text AS name FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'u'",
			[`"${fixture.schema}".workspace_member`],
		);
		expect(rows).toHaveLength(1);
		await admin.query(
			`ALTER TABLE "${fixture.schema}".workspace_member DROP CONSTRAINT "${rows[0].name}"`,
		);
		expect(
			await reason(
				fixture,
				inspector(fixture.schema, MEMBERSHIP, { bindings: "tenancy_bindings" }),
			),
		).toBe("membership:key_missing");
	});
});

describePg("columns", () => {
	test("missing, unexpected, generated, identity and defaulted columns", async () => {
		expect(
			await reason(
				await world({ user: `CREATE TABLE "user" (id text PRIMARY KEY, banned boolean)` }),
			),
		).toBe("user:column_missing:incarnation");
		expect(
			await reason(await world({}, [`ALTER TABLE rb_family ADD COLUMN extra text COLLATE "C"`])),
		).toBe("families:column_unexpected:extra");
		// A dropped column is gone.
		expect(
			await reason(
				await world({}, [
					`ALTER TABLE rb_family ADD COLUMN extra text`,
					`ALTER TABLE rb_family DROP COLUMN extra`,
				]),
			),
		).toBe("compatible");
		expect(
			await reason(
				await world({
					user: `CREATE TABLE "user" (id text PRIMARY KEY, banned boolean, incarnation text GENERATED ALWAYS AS (id || 'x') STORED)`,
				}),
			),
		).toBe("user:column_generated:incarnation");
		expect(
			await reason(
				await world({
					binding: BINDING.replace(
						"generation bigint NOT NULL",
						"generation bigint GENERATED ALWAYS AS IDENTITY",
					),
				}),
			),
		).toBe("bindings:column_default:generation");
		expect(
			await reason(
				await world({}, [`ALTER TABLE rb_binding ALTER COLUMN state SET DEFAULT 'active'`]),
			),
		).toBe("bindings:column_default:state");
	});

	test("native pg_catalog types only", async () => {
		const cases: [Partial<Tables>, readonly string[], string][] = [
			[
				{ user: `CREATE TABLE "user" (id integer PRIMARY KEY, banned boolean, incarnation text)` },
				[],
				"user:column_type:id",
			],
			[
				{ user: `CREATE TABLE "user" (id text PRIMARY KEY, banned boolean, incarnation jsonb)` },
				[],
				"user:column_type:incarnation",
			],
			[
				{ user: `CREATE TABLE "user" (id text PRIMARY KEY, banned text, incarnation text)` },
				[],
				"user:column_type:banned",
			],
			[
				{ member: MEMBER.replace("status text", "status boolean") },
				[],
				"membership:column_type:status",
			],
			[
				{ member: MEMBER.replace("tenure text", "tenure uuid") },
				[],
				"membership:column_type:tenure",
			],
			[
				{ deployment: DEPLOYMENT.replace('source text COLLATE "C"', 'source varchar COLLATE "C"') },
				[],
				"deployment:column_type:source",
			],
			[
				{ binding: BINDING.replace("generation bigint", "generation integer") },
				[],
				"bindings:column_type:generation",
			],
			[
				{ user: "" },
				[
					`CREATE DOMAIN user_key AS text`,
					`CREATE TABLE "user" (id user_key PRIMARY KEY, banned boolean, incarnation text)`,
				],
				"user:column_type:id",
			],
			// The membership subject holds user IDs: both uuid or both text.
			[
				{
					member: `CREATE TABLE workspace_member (workspace_id text NOT NULL, user_id uuid NOT NULL, tenure text, status text, UNIQUE (workspace_id, user_id))`,
				},
				[],
				"membership:column_type:user_id",
			],
		];
		for (const [replace, extra, expected] of cases)
			expect(await reason(await world(replace, extra))).toBe(expected);
	});

	test("nullability, including a NOT NULL constraint left NOT VALID", async () => {
		expect(
			await reason(
				await world({
					member: `CREATE TABLE workspace_member (workspace_id text, user_id text NOT NULL, tenure text, status text, UNIQUE (workspace_id, user_id))`,
				}),
			),
		).toBe("membership:column_nullability:workspace_id");
		expect(
			await reason(
				await world({
					binding: BINDING.replace('state text COLLATE "C" NOT NULL', 'state text COLLATE "C"'),
				}),
			),
		).toBe("bindings:column_nullability:state");
		expect(
			await reason(
				await world({
					binding: BINDING.replace(
						'user_incarnation text COLLATE "C"',
						'user_incarnation text COLLATE "C" NOT NULL',
					),
				}),
			),
		).toBe("bindings:column_nullability:user_incarnation");
		if (version >= 180000)
			expect(
				await reason(
					await world(
						{
							member: `CREATE TABLE workspace_member (workspace_id text, user_id text NOT NULL, tenure text, status text, UNIQUE (workspace_id, user_id))`,
						},
						[
							`ALTER TABLE workspace_member ADD CONSTRAINT tenant_present NOT NULL workspace_id NOT VALID`,
						],
					),
				),
			).toBe("membership:column_nullability:workspace_id");
	});

	test('collations: deterministic source text, ledger text in pg_catalog."C", matching keys', async () => {
		expect(
			await reason(
				await world({ deployment: DEPLOYMENT.replace('status text COLLATE "C"', "status text") }),
			),
		).toBe("deployment:column_collation:status");
		expect(
			await reason(
				await world({
					family: FAMILY.replace('storage text COLLATE "C"', 'storage text COLLATE "POSIX"'),
				}),
			),
		).toBe("families:column_collation:storage");
		expect(
			await reason(
				await world({ member: "" }, [
					`CREATE COLLATION folded (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
					`CREATE TABLE workspace_member (workspace_id text NOT NULL, user_id text COLLATE folded NOT NULL, tenure text, status text, UNIQUE (workspace_id, user_id))`,
				]),
			),
		).toBe("membership:column_collation:user_id");
		// A deterministic non-default source collation is fine when the key uses it too.
		expect(
			await reason(
				await world({
					user: `CREATE TABLE "user" (id text COLLATE "POSIX" PRIMARY KEY, banned boolean, incarnation text)`,
				}),
			),
		).toBe("compatible");
		// A key whose collation differs from its column's proves nothing.
		expect(
			await reason(
				await world(
					{ user: `CREATE TABLE "user" (id text NOT NULL, banned boolean, incarnation text)` },
					[`CREATE UNIQUE INDEX user_key ON "user" (id COLLATE "C")`],
				),
			),
		).toBe("user:key_missing");
	});
});

describePg("keys", () => {
	const member = (key: string) =>
		`CREATE TABLE workspace_member (workspace_id text NOT NULL, user_id text NOT NULL, tenure text, status text${key})`;

	test("only a full, unconditional, immediate default B-tree key on exactly the columns", async () => {
		const cases: [string, readonly string[], string][] = [
			["", [], "membership:key_missing"],
			[", UNIQUE (workspace_id, user_id, tenure)", [], "membership:key_missing"],
			[", UNIQUE (workspace_id)", [], "membership:key_missing"],
			[
				", UNIQUE (workspace_id, user_id) DEFERRABLE INITIALLY IMMEDIATE",
				[],
				"membership:key_missing",
			],
			[
				"",
				[
					`CREATE UNIQUE INDEX member_key ON workspace_member (workspace_id, user_id) WHERE status IS NOT NULL`,
				],
				"membership:key_missing",
			],
			[
				"",
				[`CREATE UNIQUE INDEX member_key ON workspace_member (workspace_id, lower(user_id))`],
				"membership:key_missing",
			],
			[
				"",
				[
					`CREATE UNIQUE INDEX member_key ON workspace_member (workspace_id, user_id text_pattern_ops)`,
				],
				"membership:key_missing",
			],
			[
				"",
				[`CREATE INDEX member_key ON workspace_member (workspace_id, user_id)`],
				"membership:key_missing",
			],
			[
				"",
				[
					`CREATE UNIQUE INDEX member_key ON workspace_member (user_id DESC, workspace_id) INCLUDE (status, tenure)`,
				],
				"compatible",
			],
			[", PRIMARY KEY (workspace_id, user_id)", [], "compatible"],
			[", UNIQUE NULLS NOT DISTINCT (user_id, workspace_id)", [], "compatible"],
		];
		for (const [key, extra, expected] of cases)
			expect([key, extra, await reason(await world({ member: member(key) }, extra))]).toEqual([
				key,
				extra,
				expected,
			]);
		expect(
			await reason(
				await world({
					user: `CREATE TABLE "user" (id text NOT NULL, banned boolean, incarnation text, UNIQUE (id, incarnation))`,
				}),
			),
		).toBe("user:key_missing");
		expect(
			await reason(
				await world({
					binding: BINDING.replace(
						"PRIMARY KEY (deployment_id, tenant_id, subject_type, subject_id)",
						"PRIMARY KEY (deployment_id, tenant_id, subject_id)",
					),
				}),
			),
		).toBe("bindings:key_missing");
		expect(
			await reason(
				await world({
					deployment: DEPLOYMENT.replace(
						'deployment_id text COLLATE "C" PRIMARY KEY',
						'deployment_id text COLLATE "C" NOT NULL',
					),
				}),
			),
		).toBe("deployment:key_missing");
	});
});

describePg("privileges under restricted roles", () => {
	const SKIP = !SETUP_CAPS.createrole;

	/** A scratch role granted `grants` on the fixture's schema; a pool that acts as it. */
	async function restricted(fixture: { schema: string }, grants: readonly string[]) {
		const role = await createScratchRole(`rbinsp_r_${id()}`, fixture.schema);
		roles.push(role);
		for (const grant of grants)
			await admin.query(
				grant.replaceAll("$role", `"${role.name}"`).replaceAll("$s", `"${fixture.schema}"`),
			);
		return poolFor(fixture.schema, [`-c role=${role.name}`]);
	}
	const ALL = ["rb_deployment", "rb_family", "workspace_member", '"user"', "rb_binding"];
	const usage = "GRANT USAGE ON SCHEMA $s TO $role";
	const selectAll = ALL.map((table) => `GRANT SELECT ON $s.${table} TO $role`);
	const updateOne = (except?: string) =>
		[
			["rb_deployment", "status"],
			["rb_family", "status"],
			["workspace_member", "status"],
			['"user"', "name"],
			["rb_binding", "state"],
		]
			.filter(([table]) => table !== except)
			.map(([table, column]) => `GRANT UPDATE (${column}) ON $s.${table} TO $role`);

	test.skipIf(SKIP)(
		"a restricted role with exactly the needed privileges is compatible",
		async () => {
			const fixture = await world();
			const pool = await restricted(fixture, [usage, ...selectAll, ...updateOne()]);
			const { rows } = await pool.query(
				"SELECT current_user::text AS role, rolsuper FROM pg_roles WHERE rolname = current_user",
			);
			expect(rows[0].rolsuper).toBe(false);
			expect(await reason(fixture, inspector(fixture.schema), pool)).toBe("compatible");
			const single = await world({ member: "" });
			const singlePool = await restricted(single, [
				usage,
				...selectAll.filter((grant) => !grant.includes("workspace_member")),
				...updateOne("workspace_member"),
			]);
			expect(await reason(single, inspector(single.schema, SINGLE), singlePool)).toBe("compatible");
		},
	);

	test.skipIf(SKIP)("each privilege is checked on its own", async () => {
		const fixture = await world();
		// No USAGE on the schema: the first lock is refused.
		expect(
			await reason(
				fixture,
				inspector(fixture.schema),
				await restricted(fixture, [...selectAll, ...updateOne()]),
			),
		).toBe("deployment:privilege_missing");
		// No UPDATE on any column of the user table: FOR SHARE would fail.
		expect(
			await reason(
				fixture,
				inspector(fixture.schema),
				await restricted(fixture, [usage, ...selectAll, ...updateOne('"user"')]),
			),
		).toBe("user:privilege_missing");
		// Table UPDATE (so the lock is allowed) but SELECT on the user ID alone.
		expect(
			await reason(
				fixture,
				inspector(fixture.schema),
				await restricted(fixture, [
					usage,
					...selectAll.filter((grant) => !grant.includes('"user"')),
					...updateOne('"user"'),
					`GRANT UPDATE ON $s."user" TO $role`,
					`GRANT SELECT (id) ON $s."user" TO $role`,
				]),
			),
		).toBe("user:privilege_missing:incarnation");
	});

	test.skipIf(SKIP)(
		"the real lock statements must run: column privileges alone are not enough",
		async () => {
			const fixture = await world();
			// SELECT and UPDATE on exactly the required columns of the user table: every privilege
			// function agrees, yet neither LOCK nor the ctid-ordered FOR SHARE is allowed.
			const columnsOnly = await restricted(fixture, [
				usage,
				...selectAll.filter((grant) => !grant.includes('"user"')),
				...updateOne('"user"'),
				`GRANT SELECT (id, banned, incarnation), UPDATE (id) ON $s."user" TO $role`,
			]);
			expect(await reason(fixture, inspector(fixture.schema), columnsOnly)).toBe(
				"user:privilege_missing",
			);
			// Table UPDATE lets the lock through and every function check passes; only the real
			// FOR SHARE statement, ordered by ctid like 1B.1's, is refused.
			const noCtid = await restricted(fixture, [
				usage,
				...selectAll.filter((grant) => !grant.includes('"user"')),
				...updateOne('"user"'),
				`GRANT SELECT (id, banned, incarnation), UPDATE ON $s."user" TO $role`,
			]);
			const statements: string[] = [];
			noCtid.on("connect", (client) => {
				const forward = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
				client.query = ((...args: unknown[]) => {
					const first = args[0];
					statements.push(typeof first === "string" ? first : (first as { text: string }).text);
					return forward(...args);
				}) as typeof client.query;
			});
			expect(await reason(fixture, inspector(fixture.schema), noCtid)).toBe(
				"user:privilege_missing",
			);
			expect(statements.at(-2)).toContain(`FROM "${fixture.schema}"."user" AS u`);
			expect(statements.at(-2)).toContain("FOR SHARE OF u");
			// With table SELECT as well, it is compatible.
			const full = await restricted(fixture, [usage, ...selectAll, ...updateOne()]);
			expect(await reason(fixture, inspector(fixture.schema), full)).toBe("compatible");
		},
	);

	test.skipIf(SKIP)("a privilege revoked between inspections is seen", async () => {
		const fixture = await world();
		const pool = await restricted(fixture, [usage, ...selectAll, ...updateOne()]);
		const inspection = inspector(fixture.schema);
		expect(await reason(fixture, inspection, pool)).toBe("compatible");
		const { rows } = await pool.query("SELECT current_user::text AS role");
		await admin.query(
			`REVOKE UPDATE (state) ON "${fixture.schema}".rb_binding FROM "${rows[0].role}"`,
		);
		expect(await reason(fixture, inspection, pool)).toBe("bindings:privilege_missing");
	});
});

describePg("configuration, encodings and ownership", () => {
	test("a resolved schema for every relation and five distinct relations", () => {
		const unresolved = { tables: resolveTables(undefined), dialect: "postgres" as const };
		const options = (tenancy: unknown, ledger: Record<string, string> = {}) => ({
			tenancy,
			deploymentId: "dep",
			ledger: { ...LEDGER, ...ledger },
			catalog: CATALOG,
		});
		expect(() => createMembershipSchemaInspector(options(MEMBERSHIP), unresolved)).toThrow(
			RolebookConfigurationError,
		);
		// An explicit ledger and membership schema still leave the user table unresolved.
		expect(() =>
			createMembershipSchemaInspector(
				options(
					{ ...MEMBERSHIP, membership: { ...MEMBERSHIP.membership, schema: "app" } },
					{ schema: "app" },
				),
				unresolved,
			),
		).toThrow(
			// Now refused by the catalog planner in the shared capture, before the inspection's check.
			/catalog context\.source\.user\.schema is required on PostgreSQL \(an explicit resolved schema\)/,
		);
		const resolved = { tables: resolveTables({ schema: "app" }), dialect: "postgres" as const };
		expect(() =>
			createMembershipSchemaInspector(
				options(MEMBERSHIP, { families: "workspace_member" }),
				resolved,
			),
		).toThrow(
			// Now refused by the catalog planner in the shared capture, before the inspection's check.
			/ledger_families table "app"\."workspace_member" collides with the source_membership table/,
		);
		// The same name in another schema is another table.
		expect(() =>
			createMembershipSchemaInspector(
				options(MEMBERSHIP, { schema: "ledger", bindings: "workspace_member" }),
				resolved,
			),
		).not.toThrow();
		// The catalog option: the earlier families option, a missing Sharing schema, a system
		// schema and a resource overlapping a source are refused at construction.
		const legacy = [{ family: "project", tablePrefix: "rb_project", resourceTable: "project" }];
		const { catalog: _, ...rest } = options(MEMBERSHIP);
		expect(() => createMembershipSchemaInspector({ ...rest, families: legacy }, resolved)).toThrow(
			"binding.families is not a known option",
		);
		const { sharingSchema: __, ...noSharing } = CATALOG;
		expect(() =>
			createMembershipSchemaInspector({ ...rest, catalog: noSharing }, resolved),
		).toThrow(/catalog\.sharingSchema is required on PostgreSQL/);
		expect(() =>
			createMembershipSchemaInspector(options(MEMBERSHIP, { schema: "pg_temp" }), resolved),
		).toThrow(/catalog context\.ledger\.schema must not be a system or temporary schema/);
		const project = CATALOG.descriptors.project;
		expect(() =>
			createMembershipSchemaInspector(
				{
					...rest,
					catalog: {
						...CATALOG,
						descriptors: { project: { ...project, table: ["app", "workspace_member"] } },
					},
				},
				resolved,
			),
		).toThrow(
			/resource table of project "app"\."workspace_member" collides with the source_membership table/,
		);
	});

	test("UTF8 server and client encodings are required", async () => {
		const fixture = await world();
		// One pooled connection, left on LATIN1 by an earlier borrower.
		const latin1 = new pg.Pool({ connectionString: POSTGRES_URL, max: 1 });
		pools.push(latin1);
		const borrowed = await latin1.connect();
		await borrowed.query("SET client_encoding TO 'LATIN1'");
		borrowed.release();
		const before = await fingerprint(fixture.schema);
		await expect(
			inspector(fixture.schema).inspect(latin1 as unknown as BindingPgPool),
		).rejects.toEqual(new ConsistencyUnavailableError("dependency_unavailable"));
		expect(await fingerprint(fixture.schema)).toBe(before);
		const { rows } = await latin1.query("SELECT pg_catalog.pg_client_encoding() AS encoding");
		expect(rows[0].encoding).toBe("LATIN1");
	});

	test("only the trusted, non-pipelining pool", async () => {
		const fixture = await world();
		const inspection = inspector(fixture.schema);
		await expect(inspection.inspect({} as never)).rejects.toThrow(
			"a PostgreSQL schema inspection requires the trusted driver pool",
		);
		const pipelining = new pg.Pool({ connectionString: POSTGRES_URL, max: 1 });
		pools.push(pipelining);
		(pipelining.options as { pipeline?: boolean }).pipeline = true;
		await expect(inspection.inspect(pipelining as unknown as BindingPgPool)).rejects.toThrow(
			"a PostgreSQL schema inspection requires a pool without pipelining",
		);
		expect(pipelining.totalCount).toBe(0);
	});

	test("the inspection lock waits for DDL; a lock timeout is thrown, the client stays usable", async () => {
		const fixture = await world();
		const holder = await admin.connect();
		try {
			await holder.query("BEGIN");
			await holder.query(`LOCK TABLE "${fixture.schema}".rb_family IN ACCESS EXCLUSIVE MODE`);
			const pool = poolFor(fixture.schema, ["-c lock_timeout=200"]);
			await expect(
				inspector(fixture.schema).inspect(pool as unknown as BindingPgPool),
			).rejects.toMatchObject({ code: "55P03" });
			await holder.query("ROLLBACK");
			const { rows } = await pool.query(
				"SELECT pg_catalog.current_setting('transaction_isolation') AS level",
			);
			expect(rows[0].level).toBe("read committed");
			expect(await reason(fixture, inspector(fixture.schema), pool)).toBe("compatible");
		} finally {
			await holder.query("ROLLBACK").catch(() => {});
			holder.release();
		}
	});
});
