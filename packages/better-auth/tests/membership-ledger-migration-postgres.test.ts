import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
/**
 * The ledger migration (internal, increment 1B.2b) on real PostgreSQL 17 and 18: frozen capture
 * and deterministic qualified DDL, configuration errors and identifier limits, the owned READ
 * COMMITTED transaction (lock timeout, advisory locks, inventory, table locks, commit only on
 * create), fresh creation and exact replay (empty and populated), enforcement proven by separate
 * fixture writes, partial and incompatible layouts refused without repair (checks by PostgreSQL's
 * own deparse, NOT VALID and NOT ENFORCED, references, keys, the singleton, extra indexes and
 * constraints, columns, collations, triggers, row security, inheritance, kinds, conflicting
 * names and types, a missing schema, each foreign key's generated internal triggers on both
 * sides), a type of the caller's search path that would shadow a migration name, with that path
 * restored on commit, rollback and error, rollback between steps with a clean retry, a
 * server-raised failure after earlier DDL, concurrent installs and lock timeouts, restricted
 * roles, and that the 1B.2a inspector accepts the result under a supported runtime role while
 * 1B.1 still reports `deployment_missing`.
 *
 * Each fixture owns one fresh schema, dropped afterwards; restricted roles are scratch roles made
 * by the setup role (`ROLEBOOK_POSTGRES_SETUP_URL`) and dropped afterwards, after the schemas
 * holding anything they own. Runs only with `ROLEBOOK_POSTGRES_TEST_URL`.
 */
import { createHash } from "node:crypto";
import pg from "pg";
import type { QueryExecutor } from "../src/directory.js";
import { RolebookConfigurationError } from "../src/errors.js";
import {
	type BindingPgPool,
	createMembershipBindingVerifier,
	withPostgresBindingWrite,
} from "../src/membership-binding.js";
import { createMembershipSchemaInspector } from "../src/membership-inspection.js";
import {
	createMembershipLedgerMigrator,
	type LedgerMigrationValidation,
	MembershipLedgerMigrationError,
} from "../src/membership-ledger-migration.js";
import { resolveTables } from "../src/tables.js";
import { createScratchRole, SETUP_CAPS } from "./pg-setup.js";
import { POSTGRES_URL } from "./pg.js";

setDefaultTimeout(30_000);

const id = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

let admin: pg.Pool;
let version = 0;
const pools: pg.Pool[] = [];
const schemas: string[] = [];
const roles: { readonly name: string; drop(owner: pg.Pool): Promise<void> }[] = [];

/** `keep`: idle clients stay connected, so consecutive calls share one session. */
function poolFor(settings: string[] = [], max = 2, keep = false): pg.Pool {
	const pool = new pg.Pool({
		connectionString: POSTGRES_URL,
		max,
		idleTimeoutMillis: keep ? 0 : 1,
		options: ["-c statement_timeout=10000", ...settings].join(" "),
	});
	pool.on("error", () => {});
	pools.push(pool);
	return pool;
}

async function schema(): Promise<string> {
	const name = `rbmig_${id()}`;
	schemas.push(name);
	await admin.query(`CREATE SCHEMA "${name}"`);
	return name;
}

function migrator(name: string, ledger: Record<string, unknown> = LEDGER, extra = {}) {
	return createMembershipLedgerMigrator({
		dialect: "postgres",
		ledger: { schema: name, ...ledger },
		...extra,
	});
}

const asPool = (pool: pg.Pool) => pool as unknown as BindingPgPool;

/**
 * Relations, columns, constraints, indexes, triggers of `schema`, its row counts and locks. Only
 * client backends' relation locks count: autovacuum may lock a fixture table between two snapshots.
 */
async function fingerprint(name: string): Promise<string> {
	const { rows } = await admin.query(
		`SELECT 'r:' || c.relname || ':' || c.relkind::text || ':' || c.oid::text AS item FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1
UNION ALL SELECT 'a:' || c.relname || '.' || a.attname || ':' || a.atttypid::regtype::text || ':' || a.attnotnull::text FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL SELECT 'c:' || conname || ':' || pg_get_constraintdef(co.oid) FROM pg_constraint co JOIN pg_namespace n ON n.oid = co.connamespace WHERE n.nspname = $1
UNION ALL SELECT 't:' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal
ORDER BY 1`,
		[name],
	);
	const counts = await admin.query(
		`SELECT (SELECT count(*) FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid AND s.backend_type = 'client backend' JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1)::text || '/' || (SELECT count(*) FROM pg_locks WHERE locktype = 'advisory')::text AS n`,
		[name],
	);
	return `${rows.map((row) => row.item).join("\n")}\n#${counts.rows[0]?.n}`;
}

const describeStatus = (result: LedgerMigrationValidation): string =>
	result.status === "incompatible"
		? `incompatible:${result.relation ?? "-"}:${result.reason}${result.object === undefined ? "" : `:${result.object}`}`
		: result.status === "partial"
			? `partial:${result.present.join("+")}`
			: result.status;

/** Validate, then apply: both refuse, nothing changes, nothing is left locked. */
async function refused(name: string, pool: pg.Pool, migration = migrator(name)): Promise<string> {
	const before = await fingerprint(name);
	const found = await migration.validate(asPool(pool));
	expect(Object.isFrozen(found)).toBe(true);
	let error: unknown;
	try {
		await migration.apply(asPool(pool));
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(MembershipLedgerMigrationError);
	expect((error as MembershipLedgerMigrationError).detail).toEqual(found as never);
	expect(await fingerprint(name)).toBe(before);
	return describeStatus(found);
}

/** A schema with the migration applied by the test role, then `extra` statements. */
async function migrated(extra: readonly string[] = []) {
	const name = await schema();
	const pool = poolFor();
	expect(await migrator(name).apply(asPool(pool))).toEqual({ status: "created" });
	for (const sql of extra) await admin.query(sql.replaceAll("$s", `"${name}"`));
	return { name, pool };
}

type Around = (
	sql: string,
	values: readonly unknown[],
	forward: () => Promise<pg.QueryResult>,
) => Promise<pg.QueryResult>;

/**
 * Records every statement of `pool`'s clients; `around` may fail one, act before it is sent or
 * change the rows the server answered (the statement function's own seam, no product hook).
 */
function recording(pool: pg.Pool, around: Around = (_sql, _values, forward) => forward()) {
	const statements: string[] = [];
	pool.on("connect", (client) => {
		const forward = client.query.bind(client) as (...args: unknown[]) => Promise<pg.QueryResult>;
		client.query = ((...args: unknown[]) => {
			const first = args[0];
			const sql = typeof first === "string" ? first : (first as { text: string }).text;
			statements.push(sql);
			const values = Array.isArray(args[1]) ? (args[1] as unknown[]) : [];
			return around(sql, values, () => forward(...args));
		}) as typeof client.query;
	});
	return statements;
}

/** An `around` that fails the statement `fail` names, client-side, before it is sent. */
const failing =
	(fail: (sql: string) => Error | undefined): Around =>
	(sql, _values, forward) => {
		const error = fail(sql);
		return error === undefined ? forward() : Promise.reject(error);
	};

const describePg = POSTGRES_URL === undefined ? describe.skip : describe;

/** Whether the test role is a superuser: only then can internal triggers really be disabled. */
const SUPERUSER =
	POSTGRES_URL !== undefined &&
	(await (async () => {
		const probe = new pg.Client({ connectionString: POSTGRES_URL });
		await probe.connect();
		try {
			return (
				(await probe.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).rows[0]
					.rolsuper === true
			);
		} finally {
			await probe.end();
		}
	})());

beforeAll(async () => {
	if (POSTGRES_URL === undefined) return;
	admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 3 });
	const { rows } = await admin.query("SELECT current_setting('server_version_num')::int AS v");
	version = rows[0].v;
});

afterAll(async () => {
	if (POSTGRES_URL === undefined) return;
	for (const pool of pools) await pool.end().catch(() => {});
	// Schemas first: they hold what the scratch roles own.
	for (const name of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
	for (const role of roles) await role.drop(admin).catch(() => {});
	await admin.end();
});

describe("capture (no database)", () => {
	test("configuration errors are RolebookConfigurationError", () => {
		const bad: unknown[] = [
			{ dialect: "postgres", ledger: LEDGER },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: undefined } },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "pg_catalog" } },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "pg_temp_3" } },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "information_schema" } },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "s", families: "rb_deployment" } },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "s", families: "pg_family" } },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "s", families: "rblm_x" } },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "s" }, lockTimeoutMs: 0 },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "s" }, lockTimeoutMs: 1.5 },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "s" }, lockTimeoutMs: 600_001 },
			{ dialect: "postgres", ledger: { ...LEDGER, schema: "s" }, lockTimeoutMs: "100" },
		];
		for (const options of bad)
			expect(() => createMembershipLedgerMigrator(options)).toThrow(RolebookConfigurationError);
		// Case is significant on PostgreSQL: these are three distinct tables.
		expect(() =>
			createMembershipLedgerMigrator({
				dialect: "postgres",
				ledger: { schema: "s", deployment: "d", families: "D", bindings: "b" },
				lockTimeoutMs: 600_000,
			}),
		).not.toThrow();
	});

	test("qualified, deterministic, frozen statements", () => {
		const migration = migrator("Ledger");
		expect(migration.dialect).toBe("postgres");
		const statements = migration.statements();
		expect(Object.isFrozen(statements)).toBe(true);
		expect(migration.statements()).toBe(statements);
		expect(migrator("Ledger").statements()).toEqual(statements);
		expect(statements[0]).toStartWith(
			'CREATE TABLE "Ledger"."rb_deployment" ("deployment_id" pg_catalog.text COLLATE pg_catalog."C" NOT NULL,',
		);
		expect(statements[0]).toMatch(
			/CONSTRAINT "rblm_dpk_[0-9a-f]{16}" PRIMARY KEY \("deployment_id"\)/,
		);
		expect(statements[1]).toMatch(
			/^CREATE UNIQUE INDEX "rblm_one_[0-9a-f]{16}" ON "Ledger"\."rb_deployment" \(\(true\)\)$/,
		);
		expect(statements[2]).toContain(
			'FOREIGN KEY ("deployment_id") REFERENCES "Ledger"."rb_deployment" ("deployment_id") ON UPDATE RESTRICT ON DELETE RESTRICT',
		);
		expect(statements[3]).toContain('"generation" pg_catalog.int8 NOT NULL');
		expect(statements[3]).toContain(
			'"membership_incarnation" pg_catalog.text COLLATE pg_catalog."C",',
		);
		for (const statement of statements) {
			expect(statement).not.toContain("IF NOT EXISTS");
			// Every type is qualified: no unqualified `text` or `bigint` for a search path to resolve.
			expect(statement).not.toMatch(/" (text|bigint|int8)\b/);
		}
	});
});

describePg("fresh creation and exact replay", () => {
	test("absent, created, migrated, already migrated; one owned READ COMMITTED transaction", async () => {
		const name = await schema();
		const pool = poolFor();
		const statements = recording(pool);
		const migration = migrator(name);
		expect(await migration.validate(asPool(pool))).toEqual({ status: "absent" });
		const validated = statements.splice(0);
		expect(validated.slice(0, 5)).toEqual([
			"",
			"BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE",
			"SHOW transaction_isolation",
			"SHOW transaction_read_only",
			"SELECT pg_catalog.set_config('lock_timeout', $1, true) AS rb_lock_timeout, pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true) AS rb_search_path",
		]);
		expect(validated.slice(5, 8)).toEqual(
			Array(3).fill("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8) AS rb_locked"),
		);
		expect(validated.at(-1)).toBe("ROLLBACK");
		expect(validated.some((sql) => sql.startsWith("CREATE"))).toBe(false);

		const created = await migration.apply(asPool(pool));
		expect(created).toEqual({ status: "created" });
		expect(Object.isFrozen(created)).toBe(true);
		const applied = statements.splice(0);
		const creates = applied.filter((sql) => sql.startsWith("CREATE"));
		expect(creates).toEqual([...migration.statements()]);
		expect(applied.at(-1)).toBe("COMMIT");
		expect(applied.some((sql) => sql.startsWith("LOCK TABLE"))).toBe(false);
		for (const table of Object.values(LEDGER)) {
			const { rows } = await admin.query(`SELECT count(*)::int AS n FROM "${name}"."${table}"`);
			expect(rows[0].n).toBe(0);
		}
		const before = await fingerprint(name);
		expect(await migration.validate(asPool(pool))).toEqual({ status: "migrated" });
		const revalidated = statements.splice(0);
		const s = `"${name}"`;
		expect(revalidated.filter((sql) => sql.startsWith("LOCK TABLE"))).toEqual([
			`LOCK TABLE ONLY ${s}."rb_deployment" IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${s}."rb_family" IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${s}."rb_binding" IN ACCESS SHARE MODE`,
		]);
		expect(revalidated.at(-1)).toBe("ROLLBACK");
		expect(await migration.apply(asPool(pool))).toEqual({ status: "already_migrated" });
		const replayed = statements.splice(0);
		expect(replayed.filter((sql) => sql.startsWith("LOCK TABLE"))).toEqual([
			`LOCK TABLE ONLY ${s}."rb_deployment" IN ACCESS EXCLUSIVE MODE`,
			`LOCK TABLE ONLY ${s}."rb_family" IN ACCESS EXCLUSIVE MODE`,
			`LOCK TABLE ONLY ${s}."rb_binding" IN ACCESS EXCLUSIVE MODE`,
		]);
		expect(replayed.at(-1)).toBe("ROLLBACK");
		expect(replayed).not.toContain("COMMIT");
		expect(replayed.some((sql) => /^(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)/.test(sql))).toBe(
			false,
		);
		expect(await fingerprint(name)).toBe(before);
	});

	test("populated ledgers replay exactly; no row is read or changed", async () => {
		const { name, pool } = await migrated([
			`INSERT INTO $s.rb_deployment VALUES ('dep', 'enrolled', '{"a":1}', '{}');
			 INSERT INTO $s.rb_family VALUES ('dep', 'project', '{}', 'enrolled');
			 INSERT INTO $s.rb_binding VALUES ('dep', 't1', 'user', 'u1', 'single', 3, 'active', NULL, 'i1')`,
		]);
		const rows = async () =>
			JSON.stringify(
				await Promise.all(
					Object.values(LEDGER).map(
						async (table) =>
							(await admin.query(`SELECT xmin::text, ctid::text, * FROM "${name}"."${table}"`))
								.rows,
					),
				),
			);
		const before = { catalog: await fingerprint(name), rows: await rows() };
		const statements = recording(pool);
		expect(await migrator(name).validate(asPool(pool))).toEqual({ status: "migrated" });
		expect(await migrator(name).apply(asPool(pool))).toEqual({ status: "already_migrated" });
		expect({ catalog: await fingerprint(name), rows: await rows() }).toEqual(before);
		for (const sql of statements) expect(sql).not.toMatch(/FROM "rbmig_[0-9a-f]+"\."rb_/);
	});

	test("63-byte names and mixed case: short derived names, no truncation", async () => {
		const name = await schema();
		const pool = poolFor();
		const ledger = {
			deployment: `D${"x".repeat(62)}`,
			families: `d${"x".repeat(62)}`,
			bindings: `b${"x".repeat(62)}`,
		};
		expect(await migrator(name, ledger).apply(asPool(pool))).toEqual({ status: "created" });
		expect(await migrator(name, ledger).validate(asPool(pool))).toEqual({ status: "migrated" });
		const { rows } = await admin.query(
			"SELECT relname FROM pg_class WHERE relnamespace = $1::regnamespace AND relkind = 'i' ORDER BY relname",
			[name],
		);
		expect(rows.map((row) => row.relname)).toHaveLength(4);
		for (const row of rows) expect(row.relname).toMatch(/^rblm_(dpk|fpk|bpk|one)_[0-9a-f]{16}$/);
	});
});

describePg("enforcement, proven by fixture writes outside the migration", () => {
	test("valid rows are accepted; every check, key, reference and the singleton refuses", async () => {
		const { name } = await migrated();
		const q = (sql: string) => admin.query(sql.replaceAll("$s", `"${name}"`));
		await q(`INSERT INTO $s.rb_deployment VALUES ('dep', 'enrolled', '{}', '{"x":[1]}')`);
		await q(`INSERT INTO $s.rb_family VALUES ('dep', 'project', '{"t":"p"}', 'enrolled')`);
		await q(
			`INSERT INTO $s.rb_binding VALUES ('dep', 't', 'user', 'u1', 'single', 9223372036854775807, 'active', NULL, NULL), ('dep', 't', 'user', 'u2', 'membership-table', 1, 's', 'm1', 'i1')`,
		);
		const rejects = async (sql: string, code: string) =>
			expect(q(sql)).rejects.toMatchObject({ code });
		await rejects(`INSERT INTO $s.rb_deployment VALUES ('dep2', 'enrolled', '{}', '{}')`, "23505");
		await rejects(`INSERT INTO $s.rb_deployment VALUES ('dep', 'enrolled', '{}', '{}')`, "23505");
		// RESTRICT both ways: PostgreSQL 18 reports restrict_violation (23001), 17 the generic
		// foreign_key_violation (23503).
		const restrict = version >= 180_000 ? "23001" : "23503";
		await rejects(`DELETE FROM $s.rb_deployment`, restrict);
		await rejects(`UPDATE $s.rb_deployment SET deployment_id = 'e'`, restrict);
		await rejects(`INSERT INTO $s.rb_family VALUES ('nobody', 'f', '{}', 'enrolled')`, "23503");
		await rejects(`INSERT INTO $s.rb_family VALUES ('dep', 'f', '[]', 'enrolled')`, "23514");
		await rejects(`INSERT INTO $s.rb_family VALUES ('dep', 'f', 'nope', 'enrolled')`, "23514");
		await rejects(`INSERT INTO $s.rb_family VALUES ('dep', '', '{}', 'enrolled')`, "23514");
		await rejects(`INSERT INTO $s.rb_family VALUES ('dep', 'f', '{}', NULL)`, "23502");
		const row = (values: string) => `INSERT INTO $s.rb_binding VALUES (${values})`;
		await rejects(row(`'dep', 't', 'user', 'u1', 'single', 2, 'active', NULL, NULL`), "23505");
		for (const values of [
			`'dep', 't', 'group', 'x', 'single', 1, 'active', NULL, NULL`,
			`'dep', 't', 'user', 'x', 'single', 0, 'active', NULL, NULL`,
			`'dep', 't', 'user', 'x', 'single', 1, 'active', 'm', NULL`,
			`'dep', 't', 'user', 'x', 'membership-table', 1, 'active', NULL, NULL`,
			`'dep', 't', 'user', 'x', 'membership-table', 1, 'active', '', NULL`,
			`'dep', 't', 'user', 'x', 'other', 1, 'active', NULL, NULL`,
			`'dep', 't', 'user', 'x', 'single', 1, 'active', NULL, ''`,
			`'dep', 't', 'user', 'x', 'single', 1, '', NULL, NULL`,
			`'dep', '', 'user', 'x', 'single', 1, 'active', NULL, NULL`,
			`'dep', 't', 'user', '', 'single', 1, 'active', NULL, NULL`,
		])
			await rejects(row(values), "23514");
		await rejects(row(`'zz', 't', 'user', 'x', 'single', 1, 'active', NULL, NULL`), "23503");
		await rejects(
			row(`'dep', 't', 'user', 'x', 'single', 9223372036854775808, 'active', NULL, NULL`),
			"22003",
		);
	});
});

describePg("partial and incompatible layouts are refused, never repaired", () => {
	test("partial installations and a missing schema", async () => {
		const name = await schema();
		const pool = poolFor();
		const [deployment, singleton, family, binding] = migrator(name).statements() as string[];
		await admin.query(deployment as string);
		await admin.query(singleton as string);
		expect(await refused(name, pool)).toBe("partial:deployment");
		const found = await migrator(name).validate(asPool(pool));
		expect(found).toEqual({
			status: "partial",
			present: ["deployment"],
			missing: ["families", "bindings"],
		});
		await admin.query(binding as string);
		expect(await refused(name, pool)).toBe("partial:deployment+bindings");
		await admin.query(family as string);
		expect(await migrator(name).validate(asPool(pool))).toEqual({ status: "migrated" });
		const nowhere = `rbmig_absent_${id()}`;
		expect(await refused(nowhere, pool, migrator(nowhere))).toBe("incompatible:-:schema_missing");
	});

	test("conflicting names, types and kinds while the ledgers are absent", async () => {
		const pool = poolFor();
		const index = (name: string) =>
			/"(rblm_one_[0-9a-f]{16})"/.exec(migrator(name).statements()[1] as string)?.[1] as string;
		const a = await schema();
		await admin.query(`CREATE TABLE "${a}"."${index(a)}" (x int)`);
		expect(await refused(a, pool)).toBe(`incompatible:-:name_conflict:${index(a)}`);
		const b = await schema();
		await admin.query(`CREATE TYPE "${b}".rb_binding AS ENUM ('x')`);
		expect(await refused(b, pool)).toBe("incompatible:-:name_conflict:rb_binding");
		const c = await schema();
		await admin.query(`CREATE VIEW "${c}".rb_family AS SELECT 1 AS x`);
		expect(await refused(c, pool)).toBe("incompatible:families:relation_kind");
		const d = await schema();
		await admin.query(`CREATE SEQUENCE "${d}".rb_deployment`);
		expect(await refused(d, pool)).toBe("incompatible:deployment:relation_kind");
	});

	test("one difference at a time, on a layout the migration created", async () => {
		const pk = (name: string, tag: string) =>
			new RegExp(`"(rblm_${tag}_[0-9a-f]{16})"`).exec(migrator(name).statements().join(" "))?.[1];
		const cases: [(string | ((name: string) => string))[], string | ((name: string) => string)][] =
			[
				[
					["ALTER TABLE $s.rb_family DROP CONSTRAINT rb_ledger_json"],
					"incompatible:families:constraint_missing:rb_ledger_json",
				],
				[
					[
						"ALTER TABLE $s.rb_binding DROP CONSTRAINT rb_ledger_generation",
						"ALTER TABLE $s.rb_binding ADD CONSTRAINT rb_ledger_generation CHECK (generation >= 0)",
					],
					"incompatible:bindings:constraint_mismatch:rb_ledger_generation",
				],
				[
					[
						"ALTER TABLE $s.rb_binding DROP CONSTRAINT rb_ledger_subject",
						"ALTER TABLE $s.rb_binding ADD CONSTRAINT rb_ledger_subject CHECK (subject_type = 'user') NOT VALID",
					],
					"incompatible:bindings:constraint_mismatch:rb_ledger_subject",
				],
				[
					["ALTER TABLE $s.rb_binding ADD CONSTRAINT extra CHECK (state <> 'x')"],
					"incompatible:bindings:constraint_unexpected:extra",
				],
				[
					["ALTER TABLE $s.rb_family ADD CONSTRAINT extra UNIQUE (storage)"],
					"incompatible:families:constraint_unexpected:extra",
				],
				[
					[
						"ALTER TABLE $s.rb_family DROP CONSTRAINT rb_ledger_deployment",
						"ALTER TABLE $s.rb_family ADD CONSTRAINT rb_ledger_deployment FOREIGN KEY (deployment_id) REFERENCES $s.rb_deployment (deployment_id) ON DELETE CASCADE ON UPDATE RESTRICT",
					],
					"incompatible:families:foreign_key_mismatch:rb_ledger_deployment",
				],
				[
					[
						"ALTER TABLE $s.rb_family DROP CONSTRAINT rb_ledger_deployment",
						"ALTER TABLE $s.rb_family ADD CONSTRAINT rb_ledger_deployment FOREIGN KEY (deployment_id) REFERENCES $s.rb_deployment (deployment_id)",
					],
					"incompatible:families:foreign_key_mismatch:rb_ledger_deployment",
				],
				[
					[
						"ALTER TABLE $s.rb_binding DROP CONSTRAINT rb_ledger_deployment",
						"ALTER TABLE $s.rb_binding ADD CONSTRAINT rb_ledger_deployment FOREIGN KEY (deployment_id) REFERENCES $s.rb_deployment (deployment_id) ON UPDATE RESTRICT ON DELETE RESTRICT DEFERRABLE",
					],
					"incompatible:bindings:constraint_mismatch:rb_ledger_deployment",
				],
				[
					[
						'CREATE TABLE $s.other (deployment_id text COLLATE "C" PRIMARY KEY)',
						"ALTER TABLE $s.rb_binding DROP CONSTRAINT rb_ledger_deployment",
						"ALTER TABLE $s.rb_binding ADD CONSTRAINT rb_ledger_deployment FOREIGN KEY (deployment_id) REFERENCES $s.other (deployment_id) ON UPDATE RESTRICT ON DELETE RESTRICT",
					],
					"incompatible:bindings:foreign_key_mismatch:rb_ledger_deployment",
				],
				[
					["CREATE INDEX extra ON $s.rb_binding (state)"],
					"incompatible:bindings:index_unexpected:extra",
				],
				[
					[(n: string) => `DROP INDEX $s."${pk(n, "one")}"`],
					(n) => `incompatible:deployment:index_missing:${pk(n, "one")}`,
				],
				[
					[
						(n: string) => `DROP INDEX $s."${pk(n, "one")}"`,
						(n: string) => `CREATE UNIQUE INDEX "${pk(n, "one")}" ON $s.rb_deployment ((false))`,
					],
					(n) => `incompatible:deployment:index_mismatch:${pk(n, "one")}`,
				],
				[
					[
						(n: string) => `DROP INDEX $s."${pk(n, "one")}"`,
						(n: string) => `CREATE UNIQUE INDEX "${pk(n, "one")}" ON $s.rb_deployment (status)`,
					],
					(n) => `incompatible:deployment:index_mismatch:${pk(n, "one")}`,
				],
				[
					['ALTER TABLE $s.rb_binding ADD COLUMN note text COLLATE "C"'],
					"incompatible:bindings:column_unexpected:note",
				],
				[
					["ALTER TABLE $s.rb_family ALTER COLUMN status TYPE varchar"],
					"incompatible:families:column_type:status",
				],
				[
					['ALTER TABLE $s.rb_family ALTER COLUMN status TYPE text COLLATE "POSIX"'],
					"incompatible:families:column_collation:status",
				],
				[
					["ALTER TABLE $s.rb_binding ALTER COLUMN state DROP NOT NULL"],
					"incompatible:bindings:column_nullability:state",
				],
				[
					["ALTER TABLE $s.rb_binding ALTER COLUMN state SET DEFAULT 'active'"],
					"incompatible:bindings:column_default:state",
				],
				[
					["ALTER TABLE $s.rb_binding RENAME COLUMN state TO status"],
					"incompatible:bindings:column_missing:state",
				],
				[
					[
						"CREATE FUNCTION $s.f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
						"CREATE TRIGGER t BEFORE INSERT ON $s.rb_family FOR EACH ROW EXECUTE FUNCTION $s.f()",
					],
					"incompatible:families:trigger_present",
				],
				[
					["ALTER TABLE $s.rb_binding ENABLE ROW LEVEL SECURITY"],
					"incompatible:bindings:relation_security",
				],
				[
					["CREATE RULE r AS ON INSERT TO $s.rb_family DO ALSO NOTIFY x"],
					"incompatible:families:relation_rules",
				],
				[
					["CREATE TABLE $s.child () INHERITS ($s.rb_binding)"],
					"incompatible:bindings:relation_inheritance",
				],
				[["ALTER TABLE $s.rb_family SET UNLOGGED"], "incompatible:families:relation_kind"],
			];
		if (version >= 180_000)
			cases.push(
				[
					[
						"ALTER TABLE $s.rb_binding DROP CONSTRAINT rb_ledger_mode",
						"ALTER TABLE $s.rb_binding ADD CONSTRAINT rb_ledger_mode CHECK ((mode = 'single' AND membership_incarnation IS NULL) OR (mode = 'membership-table' AND membership_incarnation IS NOT NULL AND membership_incarnation <> '')) NOT ENFORCED",
					],
					"incompatible:bindings:constraint_mismatch:rb_ledger_mode",
				],
				[
					[
						"ALTER TABLE $s.rb_family DROP CONSTRAINT rb_ledger_deployment",
						"ALTER TABLE $s.rb_family ADD CONSTRAINT rb_ledger_deployment FOREIGN KEY (deployment_id) REFERENCES $s.rb_deployment (deployment_id) ON UPDATE RESTRICT ON DELETE RESTRICT NOT ENFORCED",
					],
					"incompatible:families:constraint_mismatch:rb_ledger_deployment",
				],
			);
		for (const [statements, expected] of cases) {
			const name = await schema();
			const pool = poolFor();
			expect(await migrator(name).apply(asPool(pool))).toEqual({ status: "created" });
			for (const statement of statements)
				await admin.query(
					(typeof statement === "function" ? statement(name) : statement).replaceAll(
						"$s",
						`"${name}"`,
					),
				);
			const want = typeof expected === "function" ? expected(name) : expected;
			expect([statements.length, await refused(name, pool)]).toEqual([statements.length, want]);
		}
	});

	test("each foreign key's generated triggers, on both sides, matched by catalog identity", async () => {
		const { name } = await migrated();
		const oid = async (table: string) =>
			String(
				(await admin.query("SELECT $1::regclass::oid::text AS oid", [`"${name}".${table}`])).rows[0]
					.oid,
			);
		const relations = { families: await oid("rb_family"), bindings: await oid("rb_binding") };
		const NORMAL = [
			"child:check_ins:5:O:immediate",
			"child:check_upd:17:O:immediate",
			"parent:restrict_del:9:O:immediate",
			"parent:restrict_upd:17:O:immediate",
		];
		// The trigger metadata PostgreSQL itself reports for the generated keys, both relations.
		const seen: Record<string, unknown> = {};
		const plain = poolFor();
		recording(plain, async (sql, values, forward) => {
			const result = await forward();
			if (sql.startsWith("SELECT co.conname"))
				for (const row of result.rows)
					if (row.type === "f") seen[String(values[0])] = String(row.triggers).split(";");
			return result;
		});
		expect(await migrator(name).validate(asPool(plain))).toEqual({ status: "migrated" });
		expect(seen).toEqual({ [relations.families]: NORMAL, [relations.bindings]: NORMAL });
		// Variations a superuser (or an interrupted restore) could leave, supplied through the
		// statement seam so that restricted test roles exercise every refusal too.
		const set = (role: string, to: string) => (roles: string[]) =>
			roles.map((value) => (value === role ? to : value));
		const variations: [keyof typeof relations, (roles: string[]) => string[]][] = [
			["families", set(NORMAL[0] as string, "child:check_ins:5:D:immediate")],
			["families", set(NORMAL[1] as string, "child:check_upd:17:R:immediate")],
			["families", set(NORMAL[2] as string, "parent:restrict_del:9:D:immediate")],
			["families", set(NORMAL[3] as string, "parent:restrict_upd:17:A:immediate")],
			["bindings", set(NORMAL[0] as string, "child:check_ins:5:A:immediate")],
			["bindings", set(NORMAL[2] as string, "parent:restrict_del:9:R:immediate")],
			["bindings", (roles) => roles.filter((role) => !role.startsWith("child:check_upd"))],
			["bindings", (roles) => roles.filter((role) => !role.startsWith("parent:"))],
			["families", (roles) => [...roles, NORMAL[2] as string].sort()],
			["families", set(NORMAL[0] as string, "child:check_ins:5:O:other")],
			["families", set(NORMAL[2] as string, "other:restrict_del:9:O:immediate")],
			["bindings", set(NORMAL[3] as string, "parent:other:17:O:immediate")],
			["bindings", set(NORMAL[2] as string, "parent:restrict_del:8:O:immediate")],
			["families", () => []],
		];
		for (const [relation, vary] of variations) {
			const pool = poolFor();
			recording(pool, async (sql, values, forward) => {
				const result = await forward();
				if (!sql.startsWith("SELECT co.conname") || values[0] !== relations[relation])
					return result;
				const rows = result.rows.map((row) =>
					row.type === "f"
						? { ...row, triggers: vary(String(row.triggers).split(";")).join(";") }
						: row,
				);
				return { ...result, rows };
			});
			expect([vary(NORMAL), await refused(name, pool)]).toEqual([
				vary(NORMAL),
				`incompatible:${relation}:foreign_key_mismatch:rb_ledger_deployment`,
			]);
		}
	});

	test.skipIf(!SUPERUSER)(
		"internal foreign key triggers disabled or set to replica on a real catalog (superuser)",
		async () => {
			const trigger = async (name: string, table: string, routine: string) =>
				(
					await admin.query(
						`SELECT tgname FROM pg_trigger WHERE tgrelid = $1::regclass AND tgisinternal AND tgfoid = $2::regproc AND tgconstrrelid <> 0 AND tgconstraint = (SELECT oid FROM pg_constraint WHERE conrelid = $3::regclass AND contype = 'f')`,
						[`"${name}".${table}`, routine, `"${name}".rb_binding`],
					)
				).rows[0]?.tgname as string;
			const cases: [(name: string) => Promise<string[]>, string][] = [
				[async () => ["ALTER TABLE $s.rb_family DISABLE TRIGGER ALL"], "families"],
				[async () => ["ALTER TABLE $s.rb_deployment DISABLE TRIGGER ALL"], "families"],
				[
					async (name) => [
						`ALTER TABLE $s.rb_binding ENABLE REPLICA TRIGGER "${await trigger(name, "rb_binding", '"RI_FKey_check_ins"')}"`,
					],
					"bindings",
				],
				[
					async (name) => [
						`ALTER TABLE $s.rb_deployment DISABLE TRIGGER "${await trigger(name, "rb_deployment", '"RI_FKey_restrict_del"')}"`,
					],
					"bindings",
				],
			];
			for (const [statements, relation] of cases) {
				const { name, pool } = await migrated();
				for (const sql of await statements(name))
					await admin.query(sql.replaceAll("$s", `"${name}"`));
				expect(await refused(name, pool)).toBe(
					`incompatible:${relation}:foreign_key_mismatch:rb_ledger_deployment`,
				);
			}
		},
	);

	test("an independently authored equivalent with other constraint names is refused", async () => {
		const name = await schema();
		const pool = poolFor();
		const statements = migrator(name)
			.statements()
			.map((sql) => sql.replaceAll("rb_ledger_nonempty", "nonempty"));
		for (const sql of statements) await admin.query(sql);
		expect(await refused(name, pool)).toBe(
			"incompatible:deployment:constraint_unexpected:nonempty",
		);
	});
});

describePg("the caller's search path never resolves a migration name", () => {
	test("a same-named text domain earlier in the path: created, migrated, replayed; the path restored", async () => {
		const name = await schema();
		const shadow = await schema();
		await admin.query(`CREATE DOMAIN "${shadow}".text AS pg_catalog.text`);
		const pool = poolFor([`-c search_path=${shadow},pg_catalog`], 1, true);
		const session = async () =>
			(
				await pool.query(
					"SELECT pg_backend_pid() AS pid, current_setting('search_path') AS path, 'text'::regtype::oid <> 'pg_catalog.text'::regtype::oid AS shadowed",
				)
			).rows[0];
		const before = await session();
		expect(before).toMatchObject({ path: `${shadow},pg_catalog`, shadowed: true });
		const restored = async () => expect(await session()).toEqual(before);
		const migration = migrator(name);
		expect(await migration.validate(asPool(pool))).toEqual({ status: "absent" });
		await restored(); // rollback
		expect(await migration.apply(asPool(pool))).toEqual({ status: "created" });
		await restored(); // commit
		const { rows } = await admin.query(
			"SELECT DISTINCT a.atttypid::regtype::text AS type FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = $1::regnamespace AND c.relkind = 'r' AND a.attnum > 0 ORDER BY 1",
			[name],
		);
		expect(rows.map((row) => row.type)).toEqual(["bigint", "text"]);
		expect(await migration.validate(asPool(pool))).toEqual({ status: "migrated" });
		await restored();
		expect(await migration.apply(asPool(pool))).toEqual({ status: "already_migrated" });
		await restored(); // rollback of the no-op
		// A refusal (thrown after the rollback) and a database error leave the path as they found it.
		const partial = await schema();
		await admin.query(migrator(partial).statements()[0] as string);
		await expect(migrator(partial).apply(asPool(pool))).rejects.toBeInstanceOf(
			MembershipLedgerMigrationError,
		);
		await restored();
		const holder = await admin.connect();
		try {
			await holder.query("BEGIN");
			await holder.query(`LOCK TABLE "${name}".rb_binding IN ACCESS SHARE MODE`);
			await expect(
				migrator(name, LEDGER, { lockTimeoutMs: 100 }).apply(asPool(pool)),
			).rejects.toMatchObject({ code: "55P03" });
		} finally {
			await holder.query("ROLLBACK");
			holder.release();
		}
		await restored();
	});
});

describePg("failures, retries, concurrency and timeouts", () => {
	test("a failure between steps rolls everything back; a clean retry creates", async () => {
		for (const step of [0, 1, 2, 3]) {
			const name = await schema();
			const target = migrator(name).statements()[step];
			const injected = Object.assign(new Error(`injected at ${step}`), { code: "XX000" });
			let armed = true;
			const pool = poolFor();
			recording(
				pool,
				failing((sql) => {
					if (armed && sql === target) {
						armed = false;
						return injected;
					}
					return undefined;
				}),
			);
			const before = await fingerprint(name);
			await expect(migrator(name).apply(asPool(pool))).rejects.toBe(injected);
			expect(await fingerprint(name)).toBe(before);
			expect(await migrator(name).apply(asPool(pool))).toEqual({ status: "created" });
		}
	});

	test("a server-raised failure after earlier DDL: original SQLSTATE, all rolled back, clean retry", async () => {
		const name = await schema();
		const pool = poolFor([], 1, true);
		const failing = migrator(name);
		const competing = failing.statements()[2];
		// The families table, created and committed on another connection just before the
		// migration's own CREATE of it: PostgreSQL itself refuses that CREATE (42P07) after the
		// deployment and its singleton index were created in the migration's transaction.
		let raced = false;
		const statements = recording(pool, async (sql, _values, forward) => {
			if (sql === competing && !raced) {
				raced = true;
				await admin.query(`CREATE TABLE "${name}".rb_family (x int)`);
			}
			return forward();
		});
		const pid = (await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
		let error: unknown;
		try {
			await failing.apply(asPool(pool));
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(pg.DatabaseError);
		expect(error).toMatchObject({ code: "42P07" });
		expect(statements.filter((sql) => sql.startsWith("CREATE"))).toHaveLength(3);
		expect(statements.at(-1)).toBe("ROLLBACK");
		// Only the competing table survives: the deployment and its indexes were rolled back.
		const { rows } = await admin.query(
			"SELECT relname FROM pg_class WHERE relnamespace = $1::regnamespace ORDER BY relname",
			[name],
		);
		expect(rows.map((row) => row.relname)).toEqual(["rb_family"]);
		// The same session, returned clean: idle outside any transaction, holding no lock.
		const idle = await admin.query(
			"SELECT state, backend_xid IS NULL AS no_xid, (SELECT count(*)::int FROM pg_locks l WHERE l.pid = a.pid AND l.locktype <> 'virtualxid') AS locks FROM pg_stat_activity a WHERE pid = $1",
			[pid],
		);
		expect(idle.rows).toEqual([{ state: "idle", no_xid: true, locks: 0 }]);
		expect((await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid).toBe(pid);
		await admin.query(`DROP TABLE "${name}".rb_family`);
		expect(await migrator(name).apply(asPool(pool))).toEqual({ status: "created" });
		expect(await migrator(name).validate(asPool(pool))).toEqual({ status: "migrated" });
	});

	test("concurrent installs serialize: one created, the others already migrated", async () => {
		const name = await schema();
		const pool = poolFor([], 4);
		const results = await Promise.all([1, 2, 3, 4].map(() => migrator(name).apply(asPool(pool))));
		expect(results.map((result) => result.status).sort()).toEqual([
			"already_migrated",
			"already_migrated",
			"already_migrated",
			"created",
		]);
		expect(await migrator(name).validate(asPool(pool))).toEqual({ status: "migrated" });
	});

	test("a conflicting lock times out within lockTimeoutMs, rolled back, client returned idle", async () => {
		const { name, pool } = await migrated();
		const holder = await admin.connect();
		try {
			await holder.query("BEGIN");
			await holder.query(`LOCK TABLE "${name}".rb_family IN ACCESS SHARE MODE`);
			const started = Date.now();
			await expect(
				migrator(name, LEDGER, { lockTimeoutMs: 200 }).apply(asPool(pool)),
			).rejects.toMatchObject({ code: "55P03" });
			expect(Date.now() - started).toBeLessThan(5_000);
			// Validation's ACCESS SHARE does not conflict with a reader.
			expect(await migrator(name).validate(asPool(pool))).toEqual({ status: "migrated" });
			// The advisory lock of one name held elsewhere: the migrator waits, then times out.
			const key = createHash("sha256")
				.update(`rolebook:better-auth:ledger-migration:v1\0${name}\0rb_binding`)
				.digest()
				.readBigInt64BE(0);
			await holder.query("SELECT pg_advisory_xact_lock($1::int8)", [String(key)]);
			await expect(
				migrator(name, LEDGER, { lockTimeoutMs: 100 }).validate(asPool(pool)),
			).rejects.toMatchObject({ code: "55P03" });
		} finally {
			await holder.query("ROLLBACK");
			holder.release();
		}
		expect(await migrator(name).apply(asPool(pool))).toEqual({ status: "already_migrated" });
		const { rows } = await admin.query(
			"SELECT count(*)::int AS n FROM pg_stat_activity WHERE state LIKE 'idle in transaction%' AND datname = current_database()",
		);
		expect(rows[0].n).toBe(0);
	});

	test("refused pools and connections", async () => {
		const name = await schema();
		const pipelined = new pg.Pool({ connectionString: POSTGRES_URL, max: 1 });
		(pipelined.options as { pipeline?: boolean }).pipeline = true;
		await expect(migrator(name).validate(asPool(pipelined))).rejects.toBeInstanceOf(TypeError);
		await pipelined.end();
		for (const value of [null, {}, { connect() {} }])
			await expect(migrator(name).apply(value as never)).rejects.toBeInstanceOf(TypeError);
	});
});

describePg("restricted roles", () => {
	const SKIP = !SETUP_CAPS.createrole;

	async function restricted(name: string, grants: readonly string[]) {
		const role = await createScratchRole(`rbmig_r_${id()}`, name);
		roles.push(role);
		for (const grant of grants)
			await admin.query(grant.replaceAll("$role", `"${role.name}"`).replaceAll("$s", `"${name}"`));
		return { role: role.name, pool: poolFor([`-c role=${role.name}`]) };
	}

	test.skipIf(SKIP)(
		"a role with USAGE and CREATE provisions; without CREATE it cannot",
		async () => {
			const name = await schema();
			const without = await restricted(name, ["GRANT USAGE ON SCHEMA $s TO $role"]);
			await expect(migrator(name).apply(asPool(without.pool))).rejects.toMatchObject({
				code: "42501",
			});
			expect(await migrator(name).validate(asPool(without.pool))).toEqual({ status: "absent" });
			const owner = await restricted(name, ["GRANT USAGE, CREATE ON SCHEMA $s TO $role"]);
			const { rows } = await owner.pool.query(
				"SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
			);
			expect(rows[0].rolsuper).toBe(false);
			expect(await migrator(name).apply(asPool(owner.pool))).toEqual({ status: "created" });
			expect(await migrator(name).apply(asPool(owner.pool))).toEqual({
				status: "already_migrated",
			});
			// Reading the catalog needs no grant; locking a present ledger does.
			await expect(migrator(name).validate(asPool(without.pool))).rejects.toMatchObject({
				code: "42501",
			});
		},
	);

	test.skipIf(SKIP)(
		"SELECT validates; apply on a present layout needs more than SELECT",
		async () => {
			const { name } = await migrated();
			const reader = await restricted(name, [
				"GRANT USAGE ON SCHEMA $s TO $role",
				"GRANT SELECT ON ALL TABLES IN SCHEMA $s TO $role",
			]);
			expect(await migrator(name).validate(asPool(reader.pool))).toEqual({ status: "migrated" });
			await expect(migrator(name).apply(asPool(reader.pool))).rejects.toMatchObject({
				code: "42501",
			});
		},
	);

	test.skipIf(SKIP)(
		"the 1B.2a inspector accepts the generated ledgers under a runtime role; 1B.1 reports deployment_missing, then verifies fixture-owned version 1 rows",
		async () => {
			const { name } = await migrated([
				`CREATE TABLE $s."user" (id text PRIMARY KEY, banned boolean, incarnation text)`,
				`CREATE TABLE $s.workspace_member (workspace_id text NOT NULL, user_id text NOT NULL, tenure text, status text, UNIQUE (workspace_id, user_id))`,
			]);
			const runtime = await restricted(name, [
				"GRANT USAGE ON SCHEMA $s TO $role",
				"GRANT SELECT ON ALL TABLES IN SCHEMA $s TO $role",
				"GRANT UPDATE (status) ON $s.rb_deployment, $s.rb_family TO $role",
				"GRANT UPDATE (state) ON $s.rb_binding TO $role",
				'GRANT UPDATE (incarnation) ON $s."user" TO $role',
				"GRANT UPDATE (status) ON $s.workspace_member TO $role",
			]);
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
			/** The planner's catalog option: resource and Sharing schemas apart from the ledger's. */
			const catalog = {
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
			// The version 1 texts and the sources, written out independently of the planner.
			const project =
				'{"descriptorBinding":"project|app.projects|tenant_id|id|text|text|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"rolebook_control","profileId":"[\\"app\\",\\"rolebook_control\\"]","schema":"app"},"idColumn":"id","resourceSchema":"app","resourceSqlType":"text","resourceTable":"projects","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":"rolebook","sharingTablePrefix":"rb_project","tenantColumn":"tenant_id","tenantSqlType":"text"}';
			const envelope = `{"dialect":"postgres","extensions":{"accessChangeDelivery":null,"approvals":null,"delegation":null,"governance":null,"policyStore":null,"protectedWrites":null,"teams":null},"families":{"project":${project}},"sharingSchema":"rolebook","version":1}`;
			const sources: Record<string, string> = {
				"membership-table": `{"dialect":"postgres","membership":{"eligibility":{"column":"status","equals":"active"},"schema":"${name}","subject":"user_id","table":"workspace_member","tenant":"workspace_id","tenure":"tenure"},"mode":"membership-table","tenantId":null,"user":{"eligibility":{"column":"banned","equals":false},"id":"id","incarnation":"incarnation","schema":"${name}","table":"user"}}`,
				single: `{"dialect":"postgres","membership":null,"mode":"single","tenantId":"acme","user":{"eligibility":null,"id":"id","incarnation":"incarnation","schema":"${name}","table":"user"}}`,
			};
			const context = { tables: resolveTables({ schema: name }), dialect: "postgres" as const };
			for (const tenancy of [MEMBERSHIP, SINGLE]) {
				const options = { tenancy, deploymentId: "dep", ledger: LEDGER, catalog };
				expect(
					await createMembershipSchemaInspector(options, context).inspect(asPool(runtime.pool)),
				).toEqual({ compatible: true });
				const verifier = createMembershipBindingVerifier(options, context);
				const tenantId = tenancy.mode === "single" ? "acme" : "w1";
				const executor: QueryExecutor = {
					query: async (sql, values) =>
						(await runtime.pool.query(sql, values as unknown[])) as never,
				};
				expect(
					await verifier.verify({ purpose: "read", executor, tenantId, subjects: [] }),
				).toEqual({
					verified: false,
					reason: "deployment_missing",
				});
				expect(
					await withPostgresBindingWrite(asPool(runtime.pool), (lease) =>
						verifier.verify({ purpose: "write", lease, tenantId, subjects: [] }),
					),
				).toEqual({ verified: false, reason: "deployment_missing" });
				// Setup-owned rows (no runtime enrollment exists): the generated ledgers' JSON checks
				// accept the version 1 texts, which verify for the runtime role, read and leased.
				await admin.query(
					`INSERT INTO "${name}".rb_deployment (deployment_id, status, source, catalog) VALUES ('dep', 'enrolled', $1, $2)`,
					[sources[tenancy.mode], envelope],
				);
				await admin.query(
					`INSERT INTO "${name}".rb_family (deployment_id, family, storage, status) VALUES ('dep', 'project', $1, 'enrolled')`,
					[project],
				);
				const verified = {
					verified: true as const,
					evidence: {
						deploymentId: "dep",
						mode: tenancy.mode as "single" | "membership-table",
						tenantId,
						subjects: [],
					},
				};
				expect(
					await verifier.verify({ purpose: "read", executor, tenantId, subjects: [] }),
				).toEqual(verified);
				expect(
					await withPostgresBindingWrite(asPool(runtime.pool), (lease) =>
						verifier.verify({ purpose: "write", lease, tenantId, subjects: [] }),
					),
				).toEqual(verified);
				expect(
					await createMembershipSchemaInspector(options, context).inspect(asPool(runtime.pool)),
				).toEqual({ compatible: true });
				// Replay stays a no-op over the populated ledgers.
				expect(await migrator(name).apply(asPool(admin))).toEqual({ status: "already_migrated" });
				// Clean for the next mode.
				await admin.query(`DELETE FROM "${name}".rb_family`);
				await admin.query(`DELETE FROM "${name}".rb_deployment`);
			}
		},
	);
});

describePg("refusals carry structural detail only", () => {
	test("a refusal names catalog facts, never a stored value", async () => {
		const { name, pool } = await migrated([
			"ALTER TABLE $s.rb_binding ADD COLUMN secret_value text",
		]);
		await admin.query(
			`INSERT INTO "${name}".rb_deployment VALUES ('dep', 'enrolled', '{"secret":"value"}', '{}')`,
		);
		let error: unknown;
		try {
			await migrator(name).apply(asPool(pool));
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(MembershipLedgerMigrationError);
		expect(String((error as Error).message)).not.toContain('"secret"');
		expect(JSON.stringify((error as MembershipLedgerMigrationError).detail)).not.toContain(
			"enrolled",
		);
		expect((error as MembershipLedgerMigrationError).detail).toEqual({
			status: "incompatible",
			reason: "column_unexpected",
			relation: "bindings",
			object: "secret_value",
		});
	});
});
