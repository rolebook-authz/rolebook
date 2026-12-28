import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
/**
 * Registration inspection (internal, increment 1B.2d.1) on real PostgreSQL 18: the two declared
 * registries after real `@rolebook/sharing-postgres` migrations of one and two families in both
 * tenancy modes (checked against independently written expectations), with distinct resource,
 * Sharing and control schemas, quoted mixed-case resource names and a preexisting composite
 * resource key; the unqualified resolution of the Sharing binding (visible, absent from the path,
 * shadowed by a namesake); test-only writable copies of the registries for controlled drift
 * (64 families and a 65th row, duplicates replacing a missing row, every projected field, legacy
 * nulls, over-long values, unrelated rows); every known shape refusal; privileges under
 * restricted scratch roles (the `tableoid` system column included); a held conflicting lock; one
 * snapshot against a second connection; relation identity against schema swaps committed by a
 * second connection between the lock, the metadata and the row read (a locked view swapped for
 * the table it reads included), with the rows the driver received; operators of the caller's own
 * schema earlier on its `search_path`; exact frozen results that carry no stored value or catalog
 * text; statement order, encodings, configuration capture and cleanup.
 *
 * Each fixture owns fresh schemas, dropped afterwards; restricted roles are scratch roles made by
 * the setup role (`ROLEBOOK_POSTGRES_SETUP_URL`) and dropped afterwards. Every assertion runs as
 * the test role or a scratch role granted to it. Runs only with `ROLEBOOK_POSTGRES_TEST_URL`.
 */
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import pg from "pg";
import { RolebookConfigurationError } from "../src/errors.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import {
	createMembershipRegistrationInspector,
	type RegistrationInspection,
} from "../src/membership-registration-inspection.js";
import { resolveTables } from "../src/tables.js";
import { createScratchRole, SETUP_CAPS } from "./pg-setup.js";
import { POSTGRES_URL } from "./pg.js";

setDefaultTimeout(60_000);
const STATEMENT_TIMEOUT_MS = 15_000;

const id = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const q = (name: string) => `"${name.replaceAll('"', '""')}"`;

const BINDING = "rolebook_sharing_descriptor_binding";
const CONTROL_PREFIX = "ctl";
const PROFILE = `${CONTROL_PREFIX}_descriptor_profile`;
const TENANT = "00000000-0000-4000-8000-000000000001";
const SINGLE = { mode: "single", tenantId: TENANT };
const MEMBERSHIP = {
	mode: "membership-table",
	membership: { table: "member", tenant: "org_id", subject: "user_id", tenure: "id" },
};
const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

/** One fixture's schemas: two resource schemas (one mixed case), Sharing and control. */
interface Names {
	readonly resource: string;
	readonly mixed: string;
	readonly sharing: string;
	readonly control: string;
}

const callbacks: string[] = [];

/** Family `i`: `f00` … in `resource`, except `f01`, which lives in the mixed-case schema. */
function family(names: Names, index: number) {
	const type = `f${String(index).padStart(2, "0")}`;
	const mixed = index === 1;
	return {
		type,
		schema: mixed ? names.mixed : names.resource,
		table: mixed ? "BetaItems" : `${type}s`,
		resourceSqlType: mixed ? ("uuid" as const) : ("text" as const),
	};
}

function descriptor(names: Names, index: number) {
	const f = family(names, index);
	return {
		resourceType: f.type,
		table: [f.schema, f.table],
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: `rb_${f.type}`,
		tenantSqlType: "uuid" as const,
		resourceSqlType: f.resourceSqlType,
		hierarchyControl: { schema: names.control, prefix: CONTROL_PREFIX },
		resourceFromRow() {
			callbacks.push(`resourceFromRow:${f.type}`);
			throw new Error("never called");
		},
	};
}

const indexes = (count: number) => Array.from({ length: count }, (_, index) => index);

function options(names: Names, count = 2, tenancy: unknown = SINGLE, reverse = false) {
	const all = indexes(count).map((index) => descriptor(names, index));
	const types = all.map((entry) => entry.resourceType);
	return {
		tenancy,
		deploymentId: "dep",
		ledger: LEDGER,
		catalog: {
			resourceTypes: reverse ? [...types].reverse() : types,
			descriptors: Object.fromEntries(all.map((entry) => [entry.resourceType, entry])),
			sharingSchema: names.sharing,
		},
	};
}

function inspector(names: Names, count = 2, tenancy: unknown = SINGLE, reverse = false) {
	return createMembershipRegistrationInspector(options(names, count, tenancy, reverse), {
		tables: resolveTables({ schema: names.resource }),
		dialect: "postgres",
	});
}

/** The expected rows, written independently of the planner. */
const profileId = (names: Names) => JSON.stringify([names.control, CONTROL_PREFIX]);
function descriptorBinding(names: Names, index: number) {
	const f = family(names, index);
	return `${f.type}|${f.schema}.${f.table}|tenant_id|id|uuid|${f.resourceSqlType}|version|rolebook_sharing_revision`;
}
const bindingRow = (names: Names, index: number): (string | null)[] => [
	`rb_${family(names, index).type}`,
	descriptorBinding(names, index),
	names.control,
	CONTROL_PREFIX,
	profileId(names),
];
const profileRow = (names: Names, index: number): (string | null)[] => [
	`rb_${family(names, index).type}`,
	family(names, index).type,
	descriptorBinding(names, index),
	family(names, index).schema,
	names.sharing,
	profileId(names),
];

let admin: pg.Pool;
const pools: pg.Pool[] = [];
const schemas: string[] = [];
const roles: { drop(owner: pg.Pool): Promise<void> }[] = [];

/** A pool on `path`; `single`: one connection, kept, so every checkout reuses it. */
function poolFor(
	path: readonly string[],
	settings: readonly string[] = [],
	single = false,
): pg.Pool {
	const pool = new pg.Pool({
		connectionString: POSTGRES_URL,
		...(single ? { max: 1 } : { max: 2, idleTimeoutMillis: 1 }),
		options: [
			`-c search_path=${path.map(q).join(",") || "pg_catalog"}`,
			`-c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
			...settings,
		].join(" "),
	});
	pool.on("error", () => {});
	pools.push(pool);
	return pool;
}

/** A fresh empty schema, dropped afterwards. */
async function schema(prefix = "rbd"): Promise<string> {
	const name = `${prefix}_${id()}`;
	schemas.push(name);
	await admin.query(`CREATE SCHEMA ${q(name)}`);
	return name;
}

async function names(): Promise<Names> {
	const suffix = id();
	const result = {
		resource: `rbra_${suffix}`,
		mixed: `RbB_${suffix}`,
		sharing: `rbs_${suffix}`,
		control: `rbc_${suffix}`,
	};
	for (const schema of Object.values(result)) {
		schemas.push(schema);
		await admin.query(`CREATE SCHEMA ${q(schema)}`);
	}
	return result;
}

/** Real adapter migrations of `count` families, each resource with a preexisting composite key. */
async function migrated(count = 2): Promise<{ names: Names; pool: pg.Pool }> {
	const n = await names();
	for (const index of indexes(count)) {
		const f = family(n, index);
		await admin.query(
			`CREATE TABLE ${q(f.schema)}.${q(f.table)} (tenant_id uuid NOT NULL, id ${f.resourceSqlType} NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
		);
	}
	const migration = poolFor([n.sharing, "pg_catalog"]);
	const executor = createPgExecutor(migration);
	for (const index of indexes(count))
		await applyPostgresMigrations(
			executor,
			createResourceSharingMigrations(descriptor(n, index) as never),
			{ attempts: 1 },
		);
	return { names: n, pool: poolFor([n.sharing]) };
}

const BINDING_DDL = (n: Names) =>
	`CREATE TABLE ${q(n.sharing)}.${BINDING} (sharing_table_prefix text PRIMARY KEY, descriptor_binding text NOT NULL, hierarchy_control_schema text, hierarchy_control_prefix text, hierarchy_control_profile_id text)`;
const PROFILE_DDL = (n: Names) =>
	`CREATE TABLE ${q(n.control)}.${PROFILE} (sharing_table_prefix text PRIMARY KEY, resource_type text NOT NULL, descriptor_binding text NOT NULL, resource_schema text NOT NULL, sharing_schema text NOT NULL, profile_id text NOT NULL)`;

interface Copy {
	readonly binding?: (n: Names) => string;
	readonly profile?: (n: Names) => string;
	readonly bindingRows?: (n: Names) => readonly (readonly (string | null)[])[];
	readonly profileRows?: (n: Names) => readonly (readonly (string | null)[])[];
	/** Statements after the tables, before the rows. */
	readonly extra?: (n: Names) => readonly string[];
}

/** A test-only writable copy: the migrated column shapes without the adapters' guard triggers. */
async function copy(count = 2, shape: Copy = {}): Promise<{ names: Names; pool: pg.Pool }> {
	const n = await names();
	for (const sql of [
		(shape.binding ?? BINDING_DDL)(n),
		(shape.profile ?? PROFILE_DDL)(n),
		...(shape.extra?.(n) ?? []),
	])
		if (sql !== "") await admin.query(sql);
	const insert = async (table: string, rows: readonly (readonly (string | null)[])[]) => {
		for (const row of rows)
			await admin.query(
				`INSERT INTO ${table} VALUES (${row.map((_, at) => `$${at + 1}`).join(", ")})`,
				[...row],
			);
	};
	if ((shape.binding?.(n) ?? "x") !== "")
		await insert(
			`${q(n.sharing)}.${BINDING}`,
			shape.bindingRows?.(n) ?? indexes(count).map((index) => bindingRow(n, index)),
		);
	if ((shape.profile?.(n) ?? "x") !== "")
		await insert(
			`${q(n.control)}.${PROFILE}`,
			shape.profileRows?.(n) ?? indexes(count).map((index) => profileRow(n, index)),
		);
	return { names: n, pool: poolFor([n.sharing]) };
}

/**
 * Relations, columns, constraints, triggers and rules of the fixture, its rows and locks. Only
 * client backends' locks count: autovacuum may lock a fixture table between two snapshots.
 */
async function fingerprint(n: Names): Promise<string> {
	const list = Object.values(n);
	const { rows } = await admin.query(
		`SELECT 'r:' || n.nspname || '.' || c.relname || ':' || c.relkind::text AS item FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1)
UNION ALL SELECT 'a:' || c.relname || '.' || a.attname || ':' || a.atttypid::regtype::text || ':' || a.attnotnull::text FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1) AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL SELECT 'c:' || conname || ':' || pg_get_constraintdef(co.oid) FROM pg_constraint co JOIN pg_namespace n ON n.oid = co.connamespace WHERE n.nspname = ANY ($1)
UNION ALL SELECT 't:' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1) AND NOT t.tgisinternal
UNION ALL SELECT 'l:' || l.mode FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid AND s.backend_type = 'client backend' JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1)
ORDER BY 1`,
		[list],
	);
	const data: string[] = [];
	for (const table of [`${q(n.sharing)}.${BINDING}`, `${q(n.control)}.${PROFILE}`]) {
		const answer = await admin
			.query(`SELECT string_agg(t::text, ';' ORDER BY t::text) AS v FROM ONLY ${table} t`)
			.catch(() => ({ rows: [{ v: "-" }] }));
		data.push(String(answer.rows[0]?.v));
	}
	return `${rows.map((row) => row.item).join("\n")}\n#${data.join("\n#")}`;
}

const RELATIONS = ["sharing_descriptor_binding", "control_descriptorProfile"];
const REFUSALS = [
	"relation_missing",
	"relation_incompatible",
	"resolution_mismatch",
	"privilege_missing",
	"registration_mismatch",
];

/** A result is a frozen plain object of exactly its own literal fields, and nothing else. */
function assertExactResult(result: RegistrationInspection): void {
	expect(Object.isFrozen(result)).toBe(true);
	expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
	if (result.registrationsMatch === true) {
		expect(Reflect.ownKeys(result).sort()).toEqual(["registrationsMatch"]);
		expect(result).toStrictEqual({ registrationsMatch: true });
		return;
	}
	expect(Reflect.ownKeys(result).sort()).toEqual(["reason", "registrationsMatch", "relation"]);
	expect(RELATIONS).toContain(result.relation);
	expect(REFUSALS).toContain(result.reason);
	expect(result).toStrictEqual({
		registrationsMatch: false,
		relation: result.relation,
		reason: result.reason,
	});
}

const label = (result: RegistrationInspection) => {
	assertExactResult(result);
	return result.registrationsMatch ? "match" : `${result.relation}:${result.reason}`;
};

/** The result, after checking that the inspection was rolled back and left nothing behind. */
async function outcome(
	fixture: { names: Names; pool: pg.Pool },
	inspection = inspector(fixture.names),
	pool: pg.Pool = fixture.pool,
): Promise<RegistrationInspection> {
	const before = await fingerprint(fixture.names);
	const result = await inspection.inspect(pool as unknown as BindingPgPool);
	// Whatever the outcome: exact and frozen, rolled back, nothing left behind or still locked.
	assertExactResult(result);
	expect(await fingerprint(fixture.names)).toBe(before);
	return result;
}

async function reason(
	fixture: { names: Names; pool: pg.Pool },
	inspection = inspector(fixture.names),
	pool: pg.Pool = fixture.pool,
): Promise<string> {
	return label(await outcome(fixture, inspection, pool));
}

const describePg = POSTGRES_URL === undefined ? describe.skip : describe;

beforeAll(async () => {
	if (POSTGRES_URL === undefined) return;
	admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 3 });
	admin.on("error", () => {});
});

afterAll(async () => {
	if (POSTGRES_URL === undefined) return;
	for (const pool of pools) await pool.end().catch(() => {});
	for (const role of roles) await role.drop(admin).catch(() => {});
	for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${q(schema)} CASCADE`);
	await admin.end();
});

describePg("real adapter migrations", () => {
	test("one and two families in both modes match the independent expectations", async () => {
		const { rows } = await admin.query("SHOW server_version_num");
		expect(Number(rows[0].server_version_num)).toBeGreaterThanOrEqual(180000);
		for (const count of [1, 2]) {
			const fixture = await migrated(count);
			const n = fixture.names;
			const raw = async (sql: string) => (await admin.query({ text: sql, rowMode: "array" })).rows;
			expect(
				await raw(
					`SELECT sharing_table_prefix, descriptor_binding, hierarchy_control_schema, hierarchy_control_prefix, hierarchy_control_profile_id FROM ${q(n.sharing)}.${BINDING} ORDER BY 1`,
				),
			).toEqual(indexes(count).map((index) => bindingRow(n, index)));
			expect(
				await raw(
					`SELECT sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema, profile_id FROM ${q(n.control)}.${PROFILE} ORDER BY 1`,
				),
			).toEqual(indexes(count).map((index) => profileRow(n, index)));
			for (const tenancy of [SINGLE, MEMBERSHIP]) {
				const inspection = inspector(n, count, tenancy);
				expect([inspection.dialect, inspection.mode]).toEqual([
					"postgres",
					tenancy === SINGLE ? "single" : "membership-table",
				]);
				expect(Object.isFrozen(inspection)).toBe(true);
				expect(await reason(fixture, inspection)).toBe("match");
			}
			expect(await reason(fixture, inspector(n, count, SINGLE, true))).toBe("match");
			// Planned and migrated families must agree exactly.
			if (count === 2)
				expect(await reason(fixture, inspector(n, 1))).toBe(
					"sharing_descriptor_binding:registration_mismatch",
				);
			else
				expect(await reason(fixture, inspector(n, 2))).toBe(
					"sharing_descriptor_binding:registration_mismatch",
				);
		}
	});

	test("the Sharing binding must resolve unqualified on the caller's own path", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		const one = inspector(n, 1);
		// The control registry is always schema-qualified: it need not be on the path.
		expect(await reason(fixture, one, poolFor([n.resource, n.sharing]))).toBe("match");
		expect(await reason(fixture, one, poolFor([n.resource]))).toBe(
			"sharing_descriptor_binding:resolution_mismatch",
		);
		expect(await reason(fixture, one, poolFor([]))).toBe(
			"sharing_descriptor_binding:resolution_mismatch",
		);
		// A namesake earlier on the path shadows the planned relation.
		await admin.query(BINDING_DDL({ ...n, sharing: n.resource }));
		expect(await reason(fixture, one, poolFor([n.resource, n.sharing]))).toBe(
			"sharing_descriptor_binding:resolution_mismatch",
		);
		expect(await reason(fixture, one, poolFor([n.sharing, n.resource]))).toBe("match");
	});
});

describePg("registration equality on writable copies", () => {
	test("64 families match; a 65th row in either registry is a mismatch", async () => {
		const fixture = await copy(64);
		const many = inspector(fixture.names, 64);
		expect(await reason(fixture, many)).toBe("match");
		const extraBinding = await copy(64, {
			bindingRows: (n) => indexes(65).map((index) => bindingRow(n, index)),
		});
		expect(await reason(extraBinding, inspector(extraBinding.names, 64))).toBe(
			"sharing_descriptor_binding:registration_mismatch",
		);
		const extraProfile = await copy(64, {
			profileRows: (n) => indexes(65).map((index) => profileRow(n, index)),
		});
		expect(await reason(extraProfile, inspector(extraProfile.names, 64))).toBe(
			"control_descriptorProfile:registration_mismatch",
		);
		const missing = await copy(64, {
			profileRows: (n) => indexes(63).map((index) => profileRow(n, index + 1)),
		});
		expect(await reason(missing, inspector(missing.names, 64))).toBe(
			"control_descriptorProfile:registration_mismatch",
		);
		// Reversed insertion order changes nothing.
		const reversed = await copy(64, {
			bindingRows: (n) =>
				indexes(64)
					.reverse()
					.map((index) => bindingRow(n, index)),
			profileRows: (n) =>
				indexes(64)
					.reverse()
					.map((index) => profileRow(n, index)),
		});
		expect(await reason(reversed, inspector(reversed.names, 64))).toBe("match");
	});

	test("a duplicate replacing a missing row at an unchanged count is a mismatch", async () => {
		// The keys removed, so a duplicate can be stored: the shape check never certifies keys.
		const keyless = {
			binding: (n: Names) => BINDING_DDL(n).replace(" PRIMARY KEY", " NOT NULL"),
			profile: (n: Names) => PROFILE_DDL(n).replace(" PRIMARY KEY", " NOT NULL"),
		};
		const plain = await copy(2, keyless);
		expect(await reason(plain)).toBe("match");
		const binding = await copy(2, {
			...keyless,
			bindingRows: (n) => [bindingRow(n, 0), bindingRow(n, 0)],
		});
		expect(await reason(binding)).toBe("sharing_descriptor_binding:registration_mismatch");
		const profile = await copy(2, {
			...keyless,
			profileRows: (n) => [profileRow(n, 1), profileRow(n, 1)],
		});
		expect(await reason(profile)).toBe("control_descriptorProfile:registration_mismatch");
	});

	test("every projected field is compared exactly; legacy nulls and over-long values fail", async () => {
		const changes: ((value: string) => string | null)[] = [
			(value) => value.toUpperCase(),
			(value) => `${value} `,
			(value) => value.slice(0, -1),
			(value) => `${value}${"é".repeat(300)}`,
			() => "",
			() => null,
		];
		for (const [key, width, role] of [
			["bindingRows", 5, "sharing_descriptor_binding"],
			["profileRows", 6, "control_descriptorProfile"],
		] as const)
			for (let field = 0; field < width; field++)
				for (const change of changes) {
					// NULL only where the column accepts it: the binding's three hierarchy fields.
					if (change("x") === null && (key === "profileRows" || field < 2)) continue;
					const make = key === "bindingRows" ? bindingRow : profileRow;
					const fixture = await copy(2, {
						[key]: (n: Names) =>
							indexes(2).map((index) => {
								const row = make(n, index);
								if (index === 1) row[field] = change(row[field] as string);
								return row;
							}),
					});
					expect([key, field, await reason(fixture)]).toEqual([
						key,
						field,
						`${role}:registration_mismatch`,
					]);
				}
	});

	test("an unrelated extra registration, or another profile, is a mismatch", async () => {
		const other = await copy(2, {
			profileRows: (n) => [
				...indexes(2).map((index) => profileRow(n, index)),
				[
					"rb_other",
					"other",
					"other|x.others|tenant_id|id|uuid|text|version|r",
					n.resource,
					n.sharing,
					profileId(n),
				],
			],
		});
		expect(await reason(other)).toBe("control_descriptorProfile:registration_mismatch");
		const foreign = await copy(2, {
			bindingRows: (n) =>
				indexes(2).map((index) => {
					const row = bindingRow(n, index);
					row[4] = JSON.stringify([n.control, "other"]);
					return row;
				}),
		});
		expect(await reason(foreign)).toBe("sharing_descriptor_binding:registration_mismatch");
	});
});

describePg("structure", () => {
	test("a missing schema or table is relation_missing for its role, before any row", async () => {
		const noBinding = await copy(2, { binding: () => "" });
		expect(await reason(noBinding)).toBe("sharing_descriptor_binding:relation_missing");
		const noProfile = await copy(2, {
			profile: () => "",
			bindingRows: () => [["zz", "drift", null, null, null]],
		});
		expect(await reason(noProfile)).toBe("control_descriptorProfile:relation_missing");
		const fixture = await copy(2);
		await admin.query(`DROP SCHEMA ${q(fixture.names.control)} CASCADE`);
		expect(await reason(fixture)).toBe("control_descriptorProfile:relation_missing");
	});

	test("known shape refusals", async () => {
		const binding = (edit: (sql: string) => string, extra: (n: Names) => string[] = () => []) =>
			copy(2, {
				binding: (n) => edit(BINDING_DDL(n)),
				bindingRows: () => [],
				profileRows: () => [],
				extra,
			});
		const refusal = "sharing_descriptor_binding:relation_incompatible";
		const variants: ((sql: string) => string)[] = [
			(sql) => `${sql.slice(0, -1)}, extra text)`,
			(sql) => sql.replace(", hierarchy_control_profile_id text", ""),
			(sql) =>
				sql.replace("descriptor_binding text NOT NULL", "descriptor_binding varchar NOT NULL"),
			(sql) => sql.replace("descriptor_binding text NOT NULL", "descriptor_binding text"),
			(sql) =>
				sql.replace(
					"descriptor_binding text NOT NULL",
					"descriptor_binding text NOT NULL DEFAULT ''",
				),
			(sql) =>
				sql.replace(
					"descriptor_binding text NOT NULL",
					"descriptor_binding text GENERATED ALWAYS AS (sharing_table_prefix) STORED",
				),
			(sql) => sql.replace("CREATE TABLE", "CREATE UNLOGGED TABLE"),
			(sql) => sql.replace("descriptor_binding text NOT NULL", "descriptor_bindings text NOT NULL"),
			(sql) =>
				sql.replace("descriptor_binding text NOT NULL", '"Descriptor_binding" text NOT NULL'),
		];
		for (const [at, edit] of variants.entries())
			expect([at, await reason(await binding(edit))]).toEqual([at, refusal]);
		// A domain over text is not native text.
		expect(
			await reason(
				await copy(2, {
					binding: (n) =>
						`CREATE DOMAIN ${q(n.sharing)}.t AS text; ${BINDING_DDL(n).replace("descriptor_binding text", `descriptor_binding ${q(n.sharing)}.t`)}`,
					bindingRows: () => [],
					profileRows: () => [],
				}),
			),
		).toBe(refusal);
		// A NOT NULL constraint left NOT VALID (PostgreSQL 18) does not count.
		expect(
			await reason(
				await binding(
					(sql) => sql.replace("descriptor_binding text NOT NULL", "descriptor_binding text"),
					(n) => [
						`ALTER TABLE ${q(n.sharing)}.${BINDING} ADD CONSTRAINT nn NOT NULL descriptor_binding NOT VALID`,
					],
				),
			),
		).toBe(refusal);
		// Rules, row security, inheritance either way, partitions, views.
		for (const extra of [
			(n: Names) => [`CREATE RULE r AS ON INSERT TO ${q(n.sharing)}.${BINDING} DO INSTEAD NOTHING`],
			(n: Names) => [`ALTER TABLE ${q(n.sharing)}.${BINDING} ENABLE ROW LEVEL SECURITY`],
			(n: Names) => [`ALTER TABLE ${q(n.sharing)}.${BINDING} FORCE ROW LEVEL SECURITY`],
			(n: Names) => [`CREATE TABLE ${q(n.sharing)}.child () INHERITS (${q(n.sharing)}.${BINDING})`],
		])
			expect(await reason(await binding((sql) => sql, extra))).toBe(refusal);
		expect(
			await reason(
				await binding(
					(sql) => sql.replace("text PRIMARY KEY", "text NOT NULL"),
					(n) => [
						`CREATE TABLE ${q(n.sharing)}.parent (sharing_table_prefix text)`,
						`ALTER TABLE ${q(n.sharing)}.${BINDING} INHERIT ${q(n.sharing)}.parent`,
					],
				),
			),
		).toBe(refusal);
		expect(
			await reason(
				await binding((sql) =>
					sql
						.replace("text PRIMARY KEY", "text NOT NULL")
						.concat(" PARTITION BY LIST (sharing_table_prefix)"),
				),
			),
		).toBe(refusal);
		expect(
			await reason(
				await copy(2, {
					binding: (n) =>
						`CREATE TABLE ${q(n.sharing)}.hidden (sharing_table_prefix text NOT NULL, descriptor_binding text NOT NULL, hierarchy_control_schema text, hierarchy_control_prefix text, hierarchy_control_profile_id text); CREATE VIEW ${q(n.sharing)}.${BINDING} AS SELECT * FROM ${q(n.sharing)}.hidden`,
					bindingRows: () => [],
					profileRows: () => [],
				}),
			),
		).toBe(refusal);
		// Profile columns are required NOT NULL; the binding's hierarchy fields need not be.
		expect(
			await reason(
				await copy(2, {
					profile: (n) => PROFILE_DDL(n).replace("profile_id text NOT NULL", "profile_id text"),
					profileRows: () => [],
				}),
			),
		).toBe("control_descriptorProfile:relation_incompatible");
		expect(
			await reason(
				await copy(2, {
					binding: (n) =>
						BINDING_DDL(n).replace(
							"hierarchy_control_prefix text",
							"hierarchy_control_prefix text NOT NULL",
						),
				}),
			),
		).toBe("match");
		// Columns are matched by name, never by position.
		expect(
			await reason(
				await copy(2, {
					profile: (n) =>
						`CREATE TABLE ${q(n.control)}.${PROFILE} (profile_id text NOT NULL, sharing_schema text NOT NULL, resource_schema text NOT NULL, descriptor_binding text NOT NULL, resource_type text NOT NULL, sharing_table_prefix text PRIMARY KEY)`,
					profileRows: (n) =>
						indexes(2).map((index) => [...(profileRow(n, index) as string[])].reverse()),
				}),
			),
		).toBe("match");
	});
});

describePg("privileges under restricted roles", () => {
	const SKIP = !SETUP_CAPS.createrole;

	/** A scratch role granted `grants` on the fixture; a pool that acts as it. */
	async function as(fixture: { names: Names }, grants: readonly string[]) {
		const n = fixture.names;
		const role = await createScratchRole(`rbreg_r_${id()}`, n.sharing);
		roles.push({
			drop: async (owner) => {
				await owner.query(
					`REVOKE ALL ON ALL TABLES IN SCHEMA ${q(n.control)} FROM ${q(role.name)}; REVOKE ALL ON SCHEMA ${q(n.control)} FROM ${q(role.name)}`,
				);
				await role.drop(owner);
			},
		});
		for (const grant of grants)
			await admin.query(
				grant
					.replaceAll("$role", q(role.name))
					.replaceAll("$binding", `${q(n.sharing)}.${BINDING}`)
					.replaceAll("$profile", `${q(n.control)}.${PROFILE}`)
					.replaceAll("$s", q(n.sharing))
					.replaceAll("$c", q(n.control)),
			);
		return poolFor([n.sharing], [`-c role=${role.name}`]);
	}

	const usage = ["GRANT USAGE ON SCHEMA $s TO $role", "GRANT USAGE ON SCHEMA $c TO $role"];
	const select = ["GRANT SELECT ON $binding TO $role", "GRANT SELECT ON $profile TO $role"];

	test.skipIf(SKIP)(
		"exactly USAGE and SELECT suffice; write privileges are neither needed nor refused",
		async () => {
			const fixture = await migrated(1);
			const one = inspector(fixture.names, 1);
			const pool = await as(fixture, [...usage, ...select]);
			const { rows } = await pool.query(
				"SELECT current_user::text AS role, rolsuper FROM pg_roles WHERE rolname = current_user",
			);
			expect(rows[0].rolsuper).toBe(false);
			expect(await reason(fixture, one, pool)).toBe("match");
			const writer = await as(fixture, [
				...usage,
				"GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON $binding TO $role",
				"GRANT ALL ON $profile TO $role",
			]);
			expect(await reason(fixture, one, writer)).toBe("match");
		},
	);

	test.skipIf(SKIP)("each missing privilege is privilege_missing for its role", async () => {
		const fixture = await migrated(1);
		const one = inspector(fixture.names, 1);
		const cases: [readonly string[], string][] = [
			[[usage[0] as string, ...select], "control_descriptorProfile:privilege_missing"],
			[[usage[1] as string, ...select], "sharing_descriptor_binding:privilege_missing"],
			[[...usage, select[1] as string], "sharing_descriptor_binding:privilege_missing"],
			[[...usage, select[0] as string], "control_descriptorProfile:privilege_missing"],
			// UPDATE permits the lock but not the read.
			[
				[...usage, select[0] as string, "GRANT UPDATE ON $profile TO $role"],
				"control_descriptorProfile:privilege_missing",
			],
			// Column SELECT alone does not permit the table lock.
			[
				[
					...usage,
					select[0] as string,
					"GRANT SELECT (sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema, profile_id) ON $profile TO $role",
				],
				"control_descriptorProfile:privilege_missing",
			],
			// One read column withheld while the lock is permitted.
			[
				[
					...usage,
					select[0] as string,
					"GRANT UPDATE ON $profile TO $role",
					"GRANT SELECT (sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema) ON $profile TO $role",
				],
				"control_descriptorProfile:privilege_missing",
			],
			// Every declared column readable and the lock permitted, but not the `tableoid` system
			// column the row read projects: column grants never reach system columns.
			[
				[
					...usage,
					select[0] as string,
					"GRANT UPDATE ON $profile TO $role",
					"GRANT SELECT (sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema, profile_id) ON $profile TO $role",
				],
				"control_descriptorProfile:privilege_missing",
			],
		];
		for (const [grants, expected] of cases)
			expect([grants, await reason(fixture, one, await as(fixture, grants))]).toEqual([
				grants,
				expected,
			]);
	});
});

/**
 * Record every statement each connection of `pool` sends, with an optional hook before each and
 * an optional observer of each answer as the driver returned it. Each connection is wrapped once,
 * when the pool connects it, however often it is checked out again.
 */
function record(
	pool: pg.Pool,
	hook: (sql: string) => Promise<void> | void = () => {},
	observe?: (sql: string, answer: pg.QueryResult) => void,
) {
	const log: string[] = [];
	pool.on("connect", (client) => {
		const patched = client as unknown as { query: (...values: unknown[]) => unknown };
		const original = patched.query.bind(client);
		patched.query = (...values: unknown[]) => {
			const sql = typeof values[0] === "string" ? values[0] : "";
			log.push(sql);
			const run = () => {
				const answer = original(...values);
				if (observe === undefined || !(answer instanceof Promise)) return answer;
				return answer.then((result: pg.QueryResult) => {
					observe(sql, result);
					return result;
				});
			};
			const before = hook(sql);
			if (before instanceof Promise) return before.then(run);
			return run();
		};
	});
	return log;
}

describePg("ownership, locking and snapshot", () => {
	test("statement order: lock timeout and locks in role order before any snapshot; rollback", async () => {
		const fixture = await copy(2);
		const n = fixture.names;
		const pool = poolFor([n.sharing]);
		const log = record(pool);
		expect(await reason(fixture, inspector(n), pool)).toBe("match");
		const statements = log.filter((sql) => sql !== "");
		const firstLines = statements.map((sql) => sql.split("\n")[0]);
		expect(firstLines.slice(0, 7)).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE",
			"SHOW transaction_isolation",
			"SHOW transaction_read_only",
			"SET LOCAL lock_timeout = '5s'",
			`LOCK TABLE ONLY ${q(n.sharing)}.${q(BINDING)} IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${q(n.control)}.${q(PROFILE)} IN ACCESS SHARE MODE`,
			// The first snapshot: catalog metadata, after both locks.
			"SELECT c.oid::pg_catalog.text AS oid, c.relkind::pg_catalog.text AS kind,",
		]);
		expect(statements.at(-1)).toBe("ROLLBACK");
		// Both registries' metadata before either registry's rows; rows read once each, bounded,
		// with no filter, join, DISTINCT or order.
		const reads = statements.filter((sql) => sql.includes("FROM ONLY"));
		expect(reads.map((sql) => sql.split("\n")[1])).toEqual([
			`FROM ONLY ${q(n.sharing)}.${q(BINDING)} AS r`,
			`FROM ONLY ${q(n.control)}.${q(PROFILE)} AS r`,
		]);
		for (const sql of reads) {
			expect(sql.endsWith("LIMIT 3")).toBe(true);
			expect(sql).not.toMatch(/DISTINCT|JOIN|WHERE|ORDER/i);
		}
		const firstRead = statements.indexOf(reads[0] as string);
		const metadata = statements.filter((sql) => sql.includes("pg_catalog.pg_attribute"));
		expect(metadata.length).toBe(2);
		for (const sql of metadata) expect(statements.indexOf(sql)).toBeLessThan(firstRead);
	});

	test("a held conflicting lock times out as a thrown failure, then nothing is left", async () => {
		const fixture = await copy(2);
		const n = fixture.names;
		const holder = await admin.connect();
		try {
			await holder.query("BEGIN");
			await holder.query(`LOCK TABLE ${q(n.control)}.${PROFILE} IN ACCESS EXCLUSIVE MODE`);
			const error = await inspector(n)
				.inspect(fixture.pool as unknown as BindingPgPool)
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);
			expect((error as { code?: unknown }).code).toBe("55P03");
			await holder.query("ROLLBACK");
		} finally {
			holder.release();
		}
		// A writer's lock does not conflict with ACCESS SHARE.
		const writer = await admin.connect();
		try {
			await writer.query("BEGIN");
			await writer.query(`LOCK TABLE ${q(n.control)}.${PROFILE} IN ROW EXCLUSIVE MODE`);
			expect(label(await inspector(n).inspect(fixture.pool as unknown as BindingPgPool))).toBe(
				"match",
			);
			await writer.query("ROLLBACK");
		} finally {
			writer.release();
		}
		expect(await reason(fixture)).toBe("match");
	});

	test("one snapshot: a row committed by a second connection mid-inspection is not seen", async () => {
		const fixture = await copy(2);
		const n = fixture.names;
		const pool = poolFor([n.sharing]);
		let injected = false;
		record(pool, async (sql) => {
			// After the binding rows were read, before the profile rows are.
			if (!injected && sql.includes(`FROM ONLY ${q(n.control)}.${q(PROFILE)}`)) {
				injected = true;
				await admin.query(
					`INSERT INTO ${q(n.control)}.${PROFILE} VALUES ('rb_late', 'late', 'x', 'y', 'z', 'p')`,
				);
			}
		});
		expect(label(await inspector(n).inspect(pool as unknown as BindingPgPool))).toBe("match");
		expect(injected).toBe(true);
		expect(await reason(fixture)).toBe("control_descriptorProfile:registration_mismatch");
	});

	test("an operational failure is thrown after rollback, and the same pool stays usable", async () => {
		const fixture = await copy(2);
		const n = fixture.names;
		// One kept connection: the retry runs on the very connection the failure ran on.
		const pool = poolFor([n.sharing], [], true);
		// Every physical backend connection the pool opens, failure and retry together.
		let connects = 0;
		pool.on("connect", () => {
			connects += 1;
		});
		let injected = false;
		const log = record(pool, (sql) => {
			if (!injected && sql.includes(`FROM ONLY ${q(n.control)}.${q(PROFILE)}`)) {
				injected = true;
				throw new Error("injected");
			}
		});
		await expect(inspector(n).inspect(pool as unknown as BindingPgPool)).rejects.toThrow(
			"injected",
		);
		expect(injected).toBe(true);
		expect(log.at(-1)).toBe("ROLLBACK");
		expect(await fingerprint(n)).not.toMatch(/^l:/m);
		expect(await reason(fixture, inspector(n), pool)).toBe("match");
		expect(pool.totalCount).toBe(1);
		expect(connects).toBe(1);
	});

	test("UTF8 is required; a pipelining or foreign pool is refused before any checkout", async () => {
		const fixture = await copy(1);
		const n = fixture.names;
		// One pooled connection, left on LATIN1 by an earlier borrower.
		const latin = new pg.Pool({
			connectionString: POSTGRES_URL,
			max: 1,
			options: `-c search_path=${q(n.sharing)}`,
		});
		pools.push(latin);
		const borrowed = await latin.connect();
		await borrowed.query("SET client_encoding TO 'LATIN1'");
		borrowed.release();
		const before = await fingerprint(n);
		await expect(inspector(n, 1).inspect(latin as unknown as BindingPgPool)).rejects.toEqual(
			new ConsistencyUnavailableError("dependency_unavailable"),
		);
		expect(await fingerprint(n)).toBe(before);
		const { rows } = await latin.query("SELECT pg_catalog.pg_client_encoding() AS encoding");
		expect(rows[0].encoding).toBe("LATIN1");
		const pipelining = new pg.Pool({ connectionString: POSTGRES_URL, max: 1 });
		(pipelining as unknown as { options: { pipeline: boolean } }).options.pipeline = true;
		pools.push(pipelining);
		await expect(
			inspector(n, 1).inspect(pipelining as unknown as BindingPgPool),
		).rejects.toBeInstanceOf(TypeError);
		expect(pipelining.totalCount).toBe(0);
		for (const value of [null, {}, new Proxy(fixture.pool, {})])
			await expect(inspector(n, 1).inspect(value as never)).rejects.toBeInstanceOf(TypeError);
		expect(await reason(fixture, inspector(n, 1))).toBe("match");
	});
});

/**
 * Swap `schema` for `replacement` (each rename committed by the setup connection, which never
 * waits on the inspection's locks); the returned function swaps them back.
 */
async function swap(schema: string, replacement: string): Promise<() => Promise<void>> {
	const previous = `${schema}_p`;
	schemas.push(previous);
	const rename = (from: string, to: string) => `ALTER SCHEMA ${q(from)} RENAME TO ${q(to)}`;
	await admin.query(`BEGIN; ${rename(schema, previous)}; ${rename(replacement, schema)}; COMMIT`);
	return async () => {
		await admin.query(`BEGIN; ${rename(schema, replacement)}; ${rename(previous, schema)}; COMMIT`);
	};
}

/** Statements making `into.table` a copy of the Sharing binding holding the planned rows. */
function namesake(n: Names, into: string, name = BINDING, count = 2): string[] {
	const table = `${q(into)}.${q(name)}`;
	return [
		BINDING_DDL({ ...n, sharing: into }).replace(`${q(into)}.${BINDING}`, table),
		...indexes(count).map(
			(index) =>
				`INSERT INTO ${table} VALUES (${bindingRow(n, index)
					.map((value) => (value === null ? "NULL" : `'${String(value).replaceAll("'", "''")}'`))
					.join(", ")})`,
		),
	];
}

const PG_RELATION_FIRST_LINE =
	"SELECT c.oid::pg_catalog.text AS oid, c.relkind::pg_catalog.text AS kind,";

describePg("relation identity against concurrent schema swaps", () => {
	const unavailable = new ConsistencyUnavailableError("dependency_unavailable");

	/** One race: what the inspection threw, every statement it sent, and binding rows as read. */
	interface Raced<P> {
		readonly names: Names;
		readonly prepared: P;
		readonly thrown: unknown;
		readonly log: readonly string[];
		/** Each answer the driver returned to a `FROM ONLY` read of the Sharing binding name. */
		readonly reads: readonly (readonly Record<string, unknown>[])[];
	}

	/**
	 * Inspect a fixture (a fresh writable copy, shaped by `shape`) after `prepare` committed all it
	 * needs before the inspection starts, while a second connection runs `act` exactly once,
	 * committed, just before the first statement `at` matches is sent: deterministic, without any
	 * sleep. `prepare` may probe through `probe`, a pool with the inspection's own role and path.
	 * Afterwards `act`'s swap is undone, and a plain inspection of the same fixture gives `restored`
	 * (by default a match) with nothing left behind.
	 */
	async function raced<P>(race: {
		readonly at: (sql: string, n: Names) => boolean;
		readonly prepare: (n: Names, probe: pg.Pool) => Promise<P>;
		readonly act: (n: Names, prepared: P) => Promise<() => Promise<void>>;
		readonly shape?: Copy;
		readonly restored?: string;
	}): Promise<Raced<P>> {
		const fixture = await copy(2, race.shape);
		const n = fixture.names;
		const prepared = await race.prepare(n, fixture.pool);
		const pool = poolFor([n.sharing]);
		let fired = false;
		let undo: (() => Promise<void>) | undefined;
		const reads: Record<string, unknown>[][] = [];
		const log = record(
			pool,
			async (sql) => {
				if (fired || !race.at(sql, n)) return;
				fired = true;
				undo = await race.act(n, prepared);
			},
			(sql, answer) => {
				if (sql.includes(`FROM ONLY ${q(n.sharing)}.${q(BINDING)}`))
					reads.push(answer.rows as Record<string, unknown>[]);
			},
		);
		const thrown = await inspector(n)
			.inspect(pool as unknown as BindingPgPool)
			.then(
				(result) => result,
				(error: unknown) => error,
			);
		expect(fired).toBe(true);
		expect(undo).toBeDefined();
		await undo?.();
		expect(await reason(fixture)).toBe(race.restored ?? "match");
		return { names: n, prepared, thrown, log, reads };
	}

	const beforeRelation = (sql: string) => sql.startsWith(PG_RELATION_FIRST_LINE);
	const beforeRows = (sql: string, n: Names) =>
		sql.includes(`FROM ONLY ${q(n.sharing)}.${q(BINDING)}`);
	const rowReads = (log: readonly string[]) => log.filter((sql) => sql.includes("FROM ONLY"));

	/** A fresh schema holding what `fill` makes in it, committed. */
	async function filled(n: Names, fill: (n: Names, into: string) => readonly string[]) {
		const replacement = await schema();
		for (const sql of fill(n, replacement)) await admin.query(sql);
		return replacement;
	}

	/** The Sharing binding name in schema `name`; the OID a qualified name denotes now. */
	const bindingIn = (name: string) => `${q(name)}.${BINDING}`;
	async function oidOf(qualified: string): Promise<string> {
		const { rows } = await admin.query(
			"SELECT pg_catalog.to_regclass($1)::pg_catalog.oid::pg_catalog.text AS oid",
			[qualified],
		);
		const oid = rows[0].oid as string;
		expect(oid).toMatch(/^[0-9]+$/);
		return oid;
	}

	/** Only swaps in the replacement schema committed before the inspection started. */
	const swapIn = (n: Names, prepared: { readonly replacement: string }) =>
		swap(n.sharing, prepared.replacement);

	/** The planned prefixes, sorted. */
	const prefixes = (n: Names) => indexes(2).map((index) => `rb_${family(n, index).type}`);
	const readPrefixes = (rows: readonly Record<string, unknown>[]) =>
		rows.map((row) => row.rb_f0).sort();

	test("between LOCK TABLE and the metadata: the name no longer denotes the locked relation", async () => {
		// A populated namesake (found, but this backend holds no lock on it), then no table at all.
		for (const fill of [namesake, () => []]) {
			const { thrown, log } = await raced({
				at: beforeRelation,
				prepare: async (n) => ({ replacement: await filled(n, fill) }),
				act: swapIn,
			});
			expect(thrown).toEqual(unavailable);
			expect(rowReads(log)).toEqual([]);
		}
	});

	test("between LOCK TABLE and the metadata: a locked view swapped for the table it reads", async () => {
		// The binding name is a view over a valid table holding the planned rows in another schema,
		// all committed before the inspection starts. Locking the view also locked that table, so
		// once the swap puts the table under the name it passes every per-relation check: only the
		// full set of locks shows the name was locked as another relation.
		const backing = `rbd_${id()}`;
		schemas.push(backing);
		const { thrown, log } = await raced({
			shape: {
				binding: (n) =>
					[
						`CREATE SCHEMA ${q(backing)}`,
						...namesake(n, backing),
						`CREATE VIEW ${bindingIn(n.sharing)} AS SELECT * FROM ${bindingIn(backing)}`,
					].join("; "),
				bindingRows: () => [],
			},
			prepare: async (n, probe) => {
				const { rows } = await probe.query(
					`SELECT c.relkind::text AS kind, (SELECT count(*)::int FROM ${bindingIn(n.sharing)}) AS rows FROM pg_class c WHERE c.oid = $1::regclass`,
					[bindingIn(n.sharing)],
				);
				expect(rows[0]).toEqual({ kind: "v", rows: 2 });
				return { replacement: backing };
			},
			at: beforeRelation,
			act: swapIn,
			// Restored, the stationary view is refused for its kind.
			restored: "sharing_descriptor_binding:relation_incompatible",
		});
		expect(thrown).toEqual(unavailable);
		expect(log.some((sql) => sql.startsWith(PG_RELATION_FIRST_LINE))).toBe(true);
		expect(rowReads(log)).toEqual([]);
	});

	test("between the metadata and the row read: a prepared namesake holding the planned rows", async () => {
		const {
			names: n,
			prepared,
			thrown,
			reads,
		} = await raced({
			at: beforeRows,
			prepare: async (n) => {
				const replacement = await filled(n, namesake);
				return {
					replacement,
					verified: await oidOf(bindingIn(n.sharing)),
					oid: await oidOf(bindingIn(replacement)),
				};
			},
			act: swapIn,
		});
		expect(thrown).toEqual(unavailable);
		expect(prepared.oid).not.toBe(prepared.verified);
		// The driver did receive both planned rows, from the replacement.
		expect(reads.length).toBe(1);
		const rows = reads[0] ?? [];
		expect(rows.length).toBe(2);
		expect(readPrefixes(rows)).toEqual(prefixes(n));
		for (const row of rows) expect(row.rb_tableoid).toBe(prepared.oid);
	});

	test("between the metadata and the row read: a prepared empty namesake (no rows)", async () => {
		const { thrown, reads } = await raced({
			at: beforeRows,
			prepare: async (n) => ({
				replacement: await filled(n, (n, into) => [BINDING_DDL({ ...n, sharing: into })]),
			}),
			act: swapIn,
		});
		expect(thrown).toEqual(unavailable);
		expect(reads).toEqual([[]]);
	});

	test("between the metadata and the row read: a prepared row-hiding namesake (no rows)", async () => {
		const { thrown, reads } = await raced({
			at: beforeRows,
			prepare: async (n, probe) => {
				const replacement = await filled(n, namesake);
				const table = bindingIn(replacement);
				const count = async () =>
					Number((await probe.query(`SELECT count(*)::int AS c FROM ${table}`)).rows[0].c);
				expect(await count()).toBe(2);
				// The inspecting role is subject to row security.
				const { rows } = await probe.query(
					"SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user",
				);
				expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
				// Forced row security with no policy hides every row even from the owner.
				await admin.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
				await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
				expect(await count()).toBe(0);
				return { replacement };
			},
			act: swapIn,
		});
		expect(thrown).toEqual(unavailable);
		expect(reads).toEqual([[]]);
	});

	test("between the metadata and the row read: a prepared view spoofing the verified tableoid", async () => {
		const {
			names: n,
			prepared,
			thrown,
			reads,
		} = await raced({
			at: beforeRows,
			prepare: async (n) => {
				const verified = await oidOf(bindingIn(n.sharing));
				const replacement = await filled(n, (n, into) => [
					...namesake(n, into, "hidden"),
					`CREATE VIEW ${bindingIn(into)} AS SELECT ${verified}::pg_catalog.oid AS tableoid, sharing_table_prefix, descriptor_binding, hierarchy_control_schema, hierarchy_control_prefix, hierarchy_control_profile_id FROM ${q(into)}.hidden`,
				]);
				return { replacement, verified };
			},
			act: swapIn,
		});
		expect(thrown).toEqual(unavailable);
		// Both planned rows arrived claiming the verified relation: only the lock check catches it.
		expect(reads.length).toBe(1);
		const rows = reads[0] ?? [];
		expect(rows.length).toBe(2);
		expect(readPrefixes(rows)).toEqual(prefixes(n));
		for (const row of rows) expect(row.rb_tableoid).toBe(prepared.verified);
	});

	test("between the metadata and the row read: a prepared schema missing the table", async () => {
		const {
			names: n,
			thrown,
			log,
			reads,
		} = await raced({
			at: beforeRows,
			prepare: async (n) => ({ replacement: await filled(n, () => []) }),
			act: swapIn,
		});
		expect(thrown).toEqual(unavailable);
		// The read was sent and refused by the server: no answer reached the driver's caller.
		expect(rowReads(log).filter((sql) => beforeRows(sql, n)).length).toBe(1);
		expect(reads).toEqual([]);
	});

	test("between the metadata and the row read: a table created after the snapshot", async () => {
		// Created and populated only once the transaction's snapshot exists: invisible in its
		// catalog rows and its rows, yet read through the name.
		const { thrown, reads } = await raced({
			at: beforeRows,
			prepare: async () => undefined,
			act: async (n) => swap(n.sharing, await filled(n, namesake)),
		});
		expect(thrown).toEqual(unavailable);
		expect(reads).toEqual([[]]);
	});
});

/**
 * Operators of the caller's own first schema shadowing the built-in ones for these operand types:
 * each answers the opposite, or (`<=`) always true or strictly less.
 */
function poison(schemaName: string, lessOrEqual: "always" | "strict"): string[] {
	const s = q(schemaName);
	const operator = (name: string, left: string, right: string, fn: string) =>
		`CREATE OPERATOR ${s}.${name} (LEFTARG = ${left}, RIGHTARG = ${right}, FUNCTION = ${fn})`;
	return [
		`CREATE FUNCTION ${s}.rb_always(pg_catalog.int4, pg_catalog.int4) RETURNS pg_catalog.bool LANGUAGE sql IMMUTABLE AS 'SELECT true'`,
		operator(
			"<=",
			"pg_catalog.int4",
			"pg_catalog.int4",
			lessOrEqual === "always" ? `${s}.rb_always` : "pg_catalog.int4lt",
		),
		operator("=", "pg_catalog.oid", "pg_catalog.oid", "pg_catalog.oidne"),
		operator("=", "pg_catalog.int2", "pg_catalog.int2", "pg_catalog.int2ne"),
		operator(">", "pg_catalog.int2", "pg_catalog.int2", "pg_catalog.int2lt"),
		operator(">", "pg_catalog.int2", "pg_catalog.int4", "pg_catalog.int24lt"),
		operator("=", 'pg_catalog."char"', 'pg_catalog."char"', "pg_catalog.charne"),
		operator("=", "pg_catalog.name", "pg_catalog.text", "pg_catalog.namenetext"),
		operator("=", "pg_catalog.name", "pg_catalog.name", "pg_catalog.namene"),
		operator("=", "pg_catalog.text", "pg_catalog.text", "pg_catalog.textne"),
		operator("=", "pg_catalog.int4", "pg_catalog.int4", "pg_catalog.int4ne"),
	];
}

describePg("operators of the caller's own schema on its search_path", () => {
	/** A writable copy whose Sharing schema, first on the path, holds the poisoning operators. */
	async function poisoned(lessOrEqual: "always" | "strict", shape: Copy = {}) {
		const fixture = await copy(2, {
			...shape,
			extra: (n) => [...(shape.extra?.(n) ?? []), ...poison(n.sharing, lessOrEqual)],
		});
		const pool = poolFor([fixture.names.sharing, "pg_catalog"], [], true);
		return { ...fixture, pool };
	}

	/** The longest planned descriptor binding in bytes, in either supported encoding. */
	const bindingLimit = (n: Names) =>
		Math.max(...indexes(2).map((index) => descriptorBinding(n, index).length)) * 2;

	/** Inspect, capturing the Sharing binding rows exactly as the driver returned them. */
	async function captured(fixture: { names: Names; pool: pg.Pool }) {
		const n = fixture.names;
		const pool = poolFor([n.sharing, "pg_catalog"], [], true);
		const answers: Record<string, unknown>[][] = [];
		record(pool, undefined, (sql, answer) => {
			if (sql.includes(`FROM ONLY ${q(n.sharing)}.${q(BINDING)}`))
				answers.push(answer.rows as Record<string, unknown>[]);
		});
		const result = await reason(fixture, inspector(n), pool);
		expect(answers.length).toBe(1);
		const row = (answers[0] ?? []).find((entry) => entry.rb_f0 === `rb_${family(n, 1).type}`);
		expect(row).toBeDefined();
		return { result, value: row?.rb_f1, answers: answers[0] ?? [] };
	}

	test("valid registrations still match and the caller's search_path is left as it was", async () => {
		for (const lessOrEqual of ["always", "strict"] as const) {
			const fixture = await poisoned(lessOrEqual);
			const n = fixture.names;
			// The poisoning is live on this path: the contextual operators answer differently.
			const { rows } = await fixture.pool.query(
				"SELECT 3 <= 3 AS le, 1::pg_catalog.oid = 1::pg_catalog.oid AS eq, pg_catalog.current_setting('search_path') AS path",
			);
			expect([rows[0].le, rows[0].eq]).toEqual([lessOrEqual === "always", false]);
			const path = rows[0].path as string;
			expect(path).toContain(n.sharing);
			expect(await reason(fixture, inspector(n), fixture.pool)).toBe("match");
			const after = await fixture.pool.query(
				"SELECT pg_catalog.current_setting('search_path') AS path",
			);
			expect(after.rows[0].path).toBe(path);
			expect(fixture.pool.totalCount).toBe(1);
		}
	});

	test("the byte limit holds at the driver boundary: over-long values arrive as NULL", async () => {
		// Always-true `<=`: an over-long value would pass a contextual gate.
		const long = await poisoned("always", {
			bindingRows: (n) =>
				indexes(2).map((index) => {
					const row = bindingRow(n, index);
					if (index === 1) row[1] = `${row[1]}${"x".repeat(5000)}`;
					return row;
				}),
		});
		const over = await captured(long);
		expect(over.result).toBe("sharing_descriptor_binding:registration_mismatch");
		expect(over.value).toBeNull();
		for (const entry of over.answers)
			for (const [key, value] of Object.entries(entry))
				if (key.startsWith("rb_f") && typeof value === "string")
					expect(value.length).toBeLessThanOrEqual(bindingLimit(long.names));
		// Strict `<`: a value of exactly the limit must still arrive; one byte more must not.
		for (const extra of [0, 1]) {
			const edge = await poisoned("strict", {
				bindingRows: (n) =>
					indexes(2).map((index) => {
						const row = bindingRow(n, index);
						if (index === 1) {
							const value = row[1] as string;
							row[1] = `${value}${"x".repeat(bindingLimit(n) - value.length + extra)}`;
						}
						return row;
					}),
			});
			const seen = await captured(edge);
			expect(seen.result).toBe("sharing_descriptor_binding:registration_mismatch");
			if (extra === 0) {
				expect(typeof seen.value).toBe("string");
				expect((seen.value as string).length).toBe(bindingLimit(edge.names));
			} else expect(seen.value).toBeNull();
		}
	});

	test("known shape refusals are unchanged", async () => {
		const refusal = "sharing_descriptor_binding:relation_incompatible";
		const shapes: Copy[] = [
			{
				binding: (n) =>
					BINDING_DDL(n).replace("descriptor_binding text NOT NULL", "descriptor_binding text"),
				extra: (n) => [
					`ALTER TABLE ${q(n.sharing)}.${BINDING} ADD CONSTRAINT nn NOT NULL descriptor_binding NOT VALID`,
				],
			},
			{
				extra: (n) => [
					`CREATE TABLE ${q(n.sharing)}.child () INHERITS (${q(n.sharing)}.${BINDING})`,
				],
			},
			{
				extra: (n) => [
					`CREATE RULE r AS ON INSERT TO ${q(n.sharing)}.${BINDING} DO INSTEAD NOTHING`,
				],
			},
			{
				binding: (n) =>
					BINDING_DDL(n).replace(
						"descriptor_binding text NOT NULL",
						"descriptor_binding varchar NOT NULL",
					),
			},
		];
		for (const [at, shape] of shapes.entries()) {
			const fixture = await poisoned("always", {
				...shape,
				bindingRows: () => [],
				profileRows: () => [],
			});
			expect([at, await reason(fixture, inspector(fixture.names), fixture.pool)]).toEqual([
				at,
				refusal,
			]);
		}
	});
});

describePg("exact results", () => {
	test("frozen inspector and results; no stored value or catalog text in any refusal", async () => {
		const sentinel = `zzsentinel${id()}`;
		const leaks = (result: RegistrationInspection) => {
			expect(JSON.stringify(result)).not.toContain(sentinel);
			for (const value of Object.values(result)) expect(String(value)).not.toContain(sentinel);
		};
		const fixture = await copy(2);
		const inspection = inspector(fixture.names);
		expect(Object.isFrozen(inspection)).toBe(true);
		expect(Reflect.ownKeys(inspection).sort()).toEqual(["dialect", "inspect", "mode"]);
		expect(await outcome(fixture, inspection)).toStrictEqual({ registrationsMatch: true });
		const refusal = (relation: string, reason: string) => ({
			registrationsMatch: false,
			relation,
			reason,
		});
		const cases: [{ names: Names; pool: pg.Pool }, pg.Pool | undefined, object][] = [];
		// A stored value that differs.
		cases.push([
			await copy(2, {
				bindingRows: (n) =>
					indexes(2).map((index) => {
						const row = bindingRow(n, index);
						if (index === 1) row[1] = sentinel;
						return row;
					}),
			}),
			undefined,
			refusal("sharing_descriptor_binding", "registration_mismatch"),
		]);
		// An extra column with a distinctive name.
		cases.push([
			await copy(2, {
				binding: (n) => `${BINDING_DDL(n).slice(0, -1)}, ${q(sentinel)} text)`,
				bindingRows: (n) => indexes(2).map((index) => [...bindingRow(n, index), sentinel]),
			}),
			undefined,
			refusal("sharing_descriptor_binding", "relation_incompatible"),
		]);
		// No Sharing binding; the profile holds distinctive values.
		cases.push([
			await copy(2, {
				binding: () => "",
				profileRows: (n) =>
					indexes(2).map((index) => profileRow(n, index).map(() => `${sentinel}${index}`)),
			}),
			undefined,
			refusal("sharing_descriptor_binding", "relation_missing"),
		]);
		// The bare name resolving to a namesake with a distinctive column and rows.
		const shadowed = await copy(2);
		await admin.query(
			`CREATE TABLE ${q(shadowed.names.resource)}.${BINDING} (${q(sentinel)} text); INSERT INTO ${q(shadowed.names.resource)}.${BINDING} VALUES ('${sentinel}')`,
		);
		cases.push([
			shadowed,
			poolFor([shadowed.names.resource, shadowed.names.sharing]),
			refusal("sharing_descriptor_binding", "resolution_mismatch"),
		]);
		// The profile no longer readable by its owner (which keeps the lock-permitting privileges).
		const unreadable = await copy(2, {
			profileRows: (n) =>
				indexes(2).map((index) => {
					const row = profileRow(n, index);
					row[1] = sentinel;
					return row;
				}),
		});
		await admin.query(
			`REVOKE SELECT ON ${q(unreadable.names.control)}.${PROFILE} FROM CURRENT_USER`,
		);
		cases.push([unreadable, undefined, refusal("control_descriptorProfile", "privilege_missing")]);
		for (const [fixtureCase, pool, expected] of cases) {
			const result = await outcome(fixtureCase, inspector(fixtureCase.names), pool);
			expect(result).toStrictEqual(expected as RegistrationInspection);
			leaks(result);
		}
	});
});

describePg("configuration", () => {
	test("captured once: later changes change nothing; callbacks never run", async () => {
		callbacks.length = 0;
		const fixture = await copy(2);
		const input = options(fixture.names, 2);
		const inspection = createMembershipRegistrationInspector(input, {
			tables: resolveTables({ schema: fixture.names.resource }),
			dialect: "postgres",
		});
		(input.catalog as { sharingSchema: string }).sharingSchema = "elsewhere";
		(input.catalog.resourceTypes as string[]).pop();
		expect(await reason(fixture, inspection)).toBe("match");
		expect(callbacks).toEqual([]);
	});

	test("bad configuration is a RolebookConfigurationError at construction", () => {
		const n: Names = { resource: "a", mixed: "B", sharing: "s", control: "c" };
		const context = { tables: resolveTables({ schema: "a" }), dialect: "postgres" as const };
		const base = options(n);
		for (const value of [
			{ ...base, extra: 1 },
			{ ...base, catalog: { ...base.catalog, sharingSchema: undefined } },
			options(n, 65),
		])
			expect(() => createMembershipRegistrationInspector(value, context)).toThrow(
				RolebookConfigurationError,
			);
	});
});
