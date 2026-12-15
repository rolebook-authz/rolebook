import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
/**
 * Structure inspection (internal, increment 1B.2d.2) on real PostgreSQL 18: every planned Sharing
 * catalog relation after real `@rolebook/sharing-postgres` migrations of 1, 2 and 64 families
 * (594 relations) in both tenancy modes, with distinct resource, Sharing and control schemas, a
 * quoted mixed-case resource schema and table, uuid and text keys and a preexisting composite
 * resource key; then controlled drift committed by the test role on a migrated catalog: every
 * refusal reason, each attributed to its relation and family, including PostgreSQL 18 specifics
 * (NOT NULL NOT VALID, NOT ENFORCED foreign keys, stored generated columns); poisoned
 * `search_path` operators and a same-named non-built-in default function the deparser renders
 * exactly like the built-in one; restricted scratch roles (schema USAGE, table and column SELECT,
 * `tableoid`); a held conflicting lock; schema swaps committed by a second connection between the
 * locks and the identity read and before the final resolution; statement order and exact lock
 * counts; exact frozen results that carry no catalog text; nothing left behind.
 *
 * Round 2: foreign keys to the wrong parent columns, a parent whose reversed INCLUDE unique index
 * PostgreSQL picks as `conindid`, and the full-width equality operators (a rewritten catalog
 * source); defaults and CHECKs with foreign dependencies never deparsed; refusal precedence
 * (identity and the exact lock set before any refusal, then each relation completely in total
 * order); `COLLATE "C"` and nondeterministic resource keys; a recursive view swapped in between
 * the locks and the identity read; duplicate identities and lock rows; a pooled backend still
 * listing `SIReadLock`s of a finished SERIALIZABLE transaction; an INCLUDE-only resource key;
 * `VIRTUAL` generated columns; `WITHOUT OVERLAPS` keys and `conperiod`; disabled and replica-only
 * RI triggers; and the `compose` seam (`lockPostgres`, `verifyPostgres` with earlier locks)
 * driven directly in the test's own SERIALIZABLE transaction. Projected-evidence tests run the
 * plan through a statement function that rewrites chosen answers; everything runs as the
 * unprivileged test role.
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
import { captureBinding } from "../src/membership-binding-config.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import type { Row } from "../src/membership-evidence.js";
import { planStructureInspection } from "../src/membership-structure-inspection-checks.js";
import {
	createMembershipStructureInspector,
	type StructureInspection,
} from "../src/membership-structure-inspection.js";
import { resolveTables } from "../src/tables.js";
import { createScratchRole, SETUP_CAPS } from "./pg-setup.js";
import { POSTGRES_URL } from "./pg.js";

setDefaultTimeout(120_000);
const STATEMENT_TIMEOUT_MS = 30_000;

const id = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const q = (name: string) => `"${name.replaceAll('"', '""')}"`;

const CONTROL_PREFIX = "ctl";
const TENANT = "00000000-0000-4000-8000-000000000001";
const SINGLE = { mode: "single", tenantId: TENANT };
const MEMBERSHIP = {
	mode: "membership-table",
	membership: { table: "member", tenant: "org_id", subject: "user_id", tenure: "id" },
};
const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

interface Names {
	readonly resource: string;
	readonly mixed: string;
	readonly sharing: string;
	readonly control: string;
}

const callbacks: string[] = [];

/** Family `i`: `f00` … in `resource`, except `f01`, a uuid-keyed table in the mixed-case schema. */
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

const context = (names: Names) => ({
	tables: resolveTables({ schema: names.resource }),
	dialect: "postgres" as const,
});

function inspector(names: Names, count = 2, tenancy: unknown = SINGLE, reverse = false) {
	return createMembershipStructureInspector(
		options(names, count, tenancy, reverse),
		context(names),
	);
}

let admin: pg.Pool;
const pools: pg.Pool[] = [];
const schemas: string[] = [];
const roles: { drop(owner: pg.Pool): Promise<void> }[] = [];

function poolFor(path: readonly string[], settings: readonly string[] = []): pg.Pool {
	const pool = new pg.Pool({
		connectionString: POSTGRES_URL,
		max: 2,
		idleTimeoutMillis: 1,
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

async function schema(prefix = "rbx"): Promise<string> {
	const name = `${prefix}_${id()}`;
	schemas.push(name);
	await admin.query(`CREATE SCHEMA ${q(name)}`);
	return name;
}

interface Fixture {
	readonly names: Names;
	readonly pool: pg.Pool;
	readonly count: number;
}

/** Real adapter migrations of `count` families, each resource with a preexisting composite key. */
async function migrated(
	count = 2,
	resourceDdl?: (n: Names, index: number) => string,
): Promise<Fixture> {
	const suffix = id();
	const n: Names = {
		resource: `rbxr_${suffix}`,
		mixed: `RbX_${suffix}`,
		sharing: `rbxs_${suffix}`,
		control: `rbxc_${suffix}`,
	};
	for (const name of Object.values(n)) {
		schemas.push(name);
		await admin.query(`CREATE SCHEMA ${q(name)}`);
	}
	for (const index of indexes(count)) {
		const f = family(n, index);
		await admin.query(
			resourceDdl?.(n, index) ??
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
	await migration.end();
	return { names: n, pool: poolFor([n.sharing]), count };
}

/**
 * Relations, columns, constraints, triggers and locks of the fixture. Only client backends'
 * locks count: an autovacuum ANALYZE of a fixture table holds its table lock and then opens
 * the indexes with AccessShareLock, which would otherwise differ between the two snapshots.
 */
async function fingerprint(n: Names): Promise<string> {
	const { rows } = await admin.query(
		`SELECT 'r:' || n.nspname || '.' || c.relname || ':' || c.relkind::text AS item FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1)
UNION ALL SELECT 'a:' || c.relname || '.' || a.attname || ':' || a.atttypid::regtype::text || ':' || a.attnotnull::text FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1) AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL SELECT 'c:' || conname || ':' || pg_get_constraintdef(co.oid) FROM pg_constraint co JOIN pg_namespace n ON n.oid = co.connamespace WHERE n.nspname = ANY ($1)
UNION ALL SELECT 't:' || tgname || ':' || tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1)
UNION ALL SELECT 'l:' || l.mode FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid AND s.backend_type = 'client backend' JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1)
ORDER BY 1`,
		[Object.values(n)],
	);
	return rows.map((row) => row.item).join("\n");
}

const REFUSALS = [
	"relation_missing",
	"relation_incompatible",
	"resolution_mismatch",
	"privilege_missing",
	"column_mismatch",
	"collation_mismatch",
	"default_mismatch",
	"primary_key_mismatch",
	"resource_key_mismatch",
	"index_mismatch",
	"foreign_key_mismatch",
	"check_mismatch",
	"trigger_mismatch",
];

function assertExactResult(result: StructureInspection): void {
	expect(Object.isFrozen(result)).toBe(true);
	expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
	if (result.structureMatches) {
		expect(result).toStrictEqual({ structureMatches: true });
		return;
	}
	expect(Reflect.ownKeys(result).sort()).toEqual([
		"familyIndex",
		"reason",
		"relation",
		"structureMatches",
	]);
	expect(REFUSALS).toContain(result.reason);
}

const label = (result: StructureInspection) => {
	assertExactResult(result);
	return result.structureMatches
		? "match"
		: `${result.relation}:${result.familyIndex ?? "-"}:${result.reason}`;
};

async function reason(
	fixture: Fixture,
	inspection = inspector(fixture.names, fixture.count),
	pool: pg.Pool = fixture.pool,
): Promise<string> {
	const before = await fingerprint(fixture.names);
	const result = await inspection.inspect(pool as unknown as BindingPgPool);
	expect(await fingerprint(fixture.names)).toBe(before);
	return label(result);
}

/** Every statement a pool's clients send; `hook` runs before each is sent. */
function record(pool: pg.Pool, hook: (sql: string) => Promise<void> | void = () => {}) {
	const log: string[] = [];
	pool.on("connect", (client) => {
		const patched = client as unknown as { query: (...values: unknown[]) => unknown };
		const original = patched.query.bind(client);
		patched.query = (...values: unknown[]) => {
			const sql = typeof values[0] === "string" ? values[0] : "";
			log.push(sql);
			const before = hook(sql);
			if (before instanceof Promise) return before.then(() => original(...values));
			return original(...values);
		};
	});
	return log;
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
	for (const name of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${q(name)} CASCADE`);
	await admin.end();
});

/** Qualified names in a fixture. */
const S = (n: Names, table: string) => `${q(n.sharing)}.${q(table)}`;
const C = (n: Names, table: string) => `${q(n.control)}.${q(`${CONTROL_PREFIX}_${table}`)}`;
const R = (n: Names, index: number) => {
	const f = family(n, index);
	return `${q(f.schema)}.${q(f.table)}`;
};

describePg("real adapter migrations", () => {
	test("one and two families, both modes, both orders, on PostgreSQL 18", async () => {
		const { rows } = await admin.query("SHOW server_version_num");
		expect(Number(rows[0].server_version_num)).toBeGreaterThanOrEqual(180000);
		for (const count of [1, 2]) {
			const fixture = await migrated(count);
			for (const tenancy of [SINGLE, MEMBERSHIP])
				for (const reverse of [false, true])
					expect(await reason(fixture, inspector(fixture.names, count, tenancy, reverse))).toBe(
						"match",
					);
		}
		expect(callbacks).toEqual([]);
	});

	test("64 families: 594 locks in total order before the first snapshot, then a match", async () => {
		const fixture = await migrated(64);
		const n = fixture.names;
		const pool = poolFor([n.sharing]);
		const log = record(pool);
		const started = performance.now();
		expect(await reason(fixture, inspector(n, 64, SINGLE, true), pool)).toBe("match");
		expect(performance.now() - started).toBeLessThan(30_000);
		const statements = log.filter((sql) => sql !== "");
		const firstLines = statements.map((sql) => sql.split("\n")[0] as string);
		expect(firstLines.slice(0, 4)).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE",
			"SHOW transaction_isolation",
			"SHOW transaction_read_only",
			"SET LOCAL lock_timeout = '5s'",
		]);
		const locks = firstLines.slice(4, 4 + 594);
		expect(locks.every((sql) => /^LOCK TABLE ONLY .* IN ACCESS SHARE MODE$/.test(sql))).toBe(true);
		expect(new Set(locks).size).toBe(594);
		expect(locks.slice(0, 3)).toEqual([
			`LOCK TABLE ONLY ${S(n, "rolebook_sharing_descriptor_binding")} IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${C(n, "descriptor_profile")} IN ACCESS SHARE MODE`,
			`LOCK TABLE ONLY ${S(n, "rolebook_access_delivery_origin")} IN ACCESS SHARE MODE`,
		]);
		expect(locks.at(-1)).toBe(
			`LOCK TABLE ONLY ${S(n, "rb_f63_rolebook_import_receipt")} IN ACCESS SHARE MODE`,
		);
		expect(firstLines[4 + 594]?.startsWith("SELECT")).toBe(true);
		// A constant number of catalog statements, whatever the family count.
		expect(statements.length).toBeLessThan(4 + 594 + 12);
		expect(statements.at(-1)).toBe("ROLLBACK");
		// The defect in the last family, after a valid first one.
		await admin.query(`DROP TABLE ${S(n, "rb_f63_rolebook_import_receipt")}`);
		expect(await reason(fixture, inspector(n, 64))).toBe(
			"sharing_importReceipt:63:relation_missing",
		);
	});
});

describePg("refusals", () => {
	type Change = (n: Names) => readonly string[];
	const cases: readonly (readonly [string, Change, string])[] = [
		[
			"a missing Sharing table",
			(n) => [`DROP TABLE ${S(n, "rb_f01_rolebook_audit")}`],
			"sharing_audit:1:relation_missing",
		],
		[
			"a missing control table",
			(n) => [`DROP TABLE ${C(n, "hierarchy_verifier_progress")}`],
			"control_verifierProgress:-:relation_missing",
		],
		[
			"a missing control schema",
			(n) => [`DROP SCHEMA ${q(n.control)} CASCADE`],
			"control_descriptorProfile:-:relation_missing",
		],
		[
			"a view in place of a Sharing table",
			(n) => [
				`DROP TABLE ${S(n, "rb_f00_rolebook_lifecycle")}`,
				`CREATE VIEW ${S(n, "rb_f00_rolebook_lifecycle")} AS SELECT 1 AS a`,
			],
			"sharing_lifecycle:0:relation_incompatible",
		],
		[
			"a sequence in place of a control table",
			(n) => [`DROP TABLE ${C(n, "group_repair")}`, `CREATE SEQUENCE ${C(n, "group_repair")}`],
			"control_groupRepair:-:relation_incompatible",
		],
		[
			"an unlogged owned table",
			(n) => [`ALTER TABLE ${S(n, "rb_f00_rolebook_audit")} SET UNLOGGED`],
			"sharing_audit:0:relation_incompatible",
		],
		[
			"row security on an owned table",
			(n) => [`ALTER TABLE ${S(n, "rb_f01_rolebook_member")} ENABLE ROW LEVEL SECURITY`],
			"sharing_member:1:relation_incompatible",
		],
		[
			"row security on a resource",
			(n) => [`ALTER TABLE ${R(n, 1)} ENABLE ROW LEVEL SECURITY`],
			"resource:1:relation_incompatible",
		],
		[
			"a rule on an owned table",
			(n) => [
				`CREATE RULE r AS ON INSERT TO ${S(n, "rb_f00_rolebook_import_receipt")} DO ALSO NOTIFY x`,
			],
			"sharing_importReceipt:0:relation_incompatible",
		],
		[
			"an inheriting child of an owned table",
			(n) => [
				`CREATE TABLE ${q(n.resource)}.child () INHERITS (${S(n, "rb_f00_rolebook_revision_floor")})`,
			],
			"sharing_revisionFloor:0:relation_incompatible",
		],
		[
			"an extra column",
			(n) => [`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ADD COLUMN extra text`],
			"sharing_owner:0:column_mismatch",
		],
		[
			"a retyped column",
			(n) => [`ALTER TABLE ${S(n, "rb_f01_rolebook_member")} ALTER COLUMN role TYPE varchar(64)`],
			"sharing_member:1:column_mismatch",
		],
		[
			"a dropped NOT NULL",
			(n) => [`ALTER TABLE ${C(n, "policy_issuer")} ALTER COLUMN policy_store_id DROP NOT NULL`],
			"control_policyIssuer:-:column_mismatch",
		],
		[
			"NOT NULL NOT VALID (PostgreSQL 18)",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ALTER COLUMN created_by_id DROP NOT NULL`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ADD CONSTRAINT nn NOT NULL created_by_id NOT VALID`,
			],
			"sharing_owner:0:column_mismatch",
		],
		[
			"a stored generated column",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} DROP COLUMN created_by_id`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ADD COLUMN created_by_id text NOT NULL GENERATED ALWAYS AS (subject_id) STORED`,
			],
			"sharing_owner:0:column_mismatch",
		],
		[
			"a resource tenant of the wrong type",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} DROP CONSTRAINT rb_f00_rolebook_owner_resource_fk`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_member")} DROP CONSTRAINT rb_f00_rolebook_member_resource_fk`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_invitation")} DROP CONSTRAINT rb_f00_rolebook_invitation_resource_fk`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_idempotency")} DROP CONSTRAINT rb_f00_rolebook_idempotency_resource_fk`,
				`ALTER TABLE ${R(n, 0)} ALTER COLUMN tenant_id TYPE text`,
			],
			"resource:0:column_mismatch",
		],
		[
			"a resource without its version column",
			(n) => [`ALTER TABLE ${R(n, 1)} DROP COLUMN version`],
			"resource:1:column_mismatch",
		],
		[
			"an owned text column in another collation",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_member")} ALTER COLUMN role TYPE text COLLATE "C"`,
			],
			"sharing_member:0:collation_mismatch",
		],
		[
			"a resource revision default of one",
			(n) => [`ALTER TABLE ${R(n, 0)} ALTER COLUMN rolebook_sharing_revision SET DEFAULT 1`],
			"resource:0:default_mismatch",
		],
		[
			"a missing owned default",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f01_rolebook_owner")} ALTER COLUMN incarnation_id DROP DEFAULT`,
			],
			"sharing_owner:1:default_mismatch",
		],
		[
			"an extra owned default",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ALTER COLUMN created_at SET DEFAULT now()`,
			],
			"sharing_owner:0:default_mismatch",
		],
		[
			"a reordered primary key",
			(n) => [
				`ALTER TABLE ${C(n, "principal_generation")} DROP CONSTRAINT ${q(`${CONTROL_PREFIX}_principal_generation_pkey`)}`,
				`ALTER TABLE ${C(n, "principal_generation")} ADD PRIMARY KEY (subject_id, subject_type, tenant_id)`,
			],
			"control_principalGeneration:-:primary_key_mismatch",
		],
		[
			"a deferrable primary key",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_lifecycle")} DROP CONSTRAINT rb_f00_rolebook_lifecycle_pkey`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_lifecycle")} ADD PRIMARY KEY (tenant_id, resource_id, operation, idempotency_key) DEFERRABLE`,
			],
			"sharing_lifecycle:0:primary_key_mismatch",
		],
		[
			"the canonical key name held by a table",
			(n) => [`CREATE TABLE ${q(n.resource)}.rb_f00_rolebook_owner_resource_key (a int)`],
			"resource:0:resource_key_mismatch",
		],
		[
			"the canonical key name on a non-unique index",
			(n) => [`CREATE INDEX rb_f00_rolebook_owner_resource_key ON ${R(n, 0)} (tenant_id, id)`],
			"resource:0:resource_key_mismatch",
		],
		[
			"a missing lookup index",
			(n) => [`DROP INDEX ${S(n, "rb_f01_rolebook_member_subject_idx")}`],
			"sharing_member:1:index_mismatch",
		],
		[
			"a lookup index ascending where descending",
			(n) => [
				`DROP INDEX ${C(n, "hierarchy_link_children_idx")}`,
				`CREATE INDEX ${q(`${CONTROL_PREFIX}_hierarchy_link_children_idx`)} ON ${C(n, "hierarchy_link")} (tenant_id, parent_type, parent_id, subtree_height)`,
			],
			"control_link:-:index_mismatch",
		],
		[
			"an extra unique index",
			(n) => [
				`CREATE UNIQUE INDEX extra ON ${S(n, "rb_f00_rolebook_audit")} (tenant_id, event_id)`,
			],
			"sharing_audit:0:index_mismatch",
		],
		[
			"an extra partial index",
			(n) => [
				`CREATE INDEX extra ON ${S(n, "rb_f00_rolebook_audit")} (tenant_id) WHERE event_id IS NOT NULL`,
			],
			"sharing_audit:0:index_mismatch",
		],
		[
			"a family foreign key that no longer cascades",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f01_rolebook_invitation")} DROP CONSTRAINT rb_f01_rolebook_invitation_resource_fk`,
				`ALTER TABLE ${S(n, "rb_f01_rolebook_invitation")} ADD CONSTRAINT rb_f01_rolebook_invitation_resource_fk FOREIGN KEY (tenant_id, resource_id) REFERENCES ${R(n, 1)} (tenant_id, id) ON UPDATE RESTRICT ON DELETE NO ACTION`,
			],
			"sharing_invitation:1:foreign_key_mismatch",
		],
		[
			"a NOT VALID family foreign key",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} DROP CONSTRAINT rb_f00_rolebook_owner_resource_fk`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ADD CONSTRAINT rb_f00_rolebook_owner_resource_fk FOREIGN KEY (tenant_id, resource_id) REFERENCES ${R(n, 0)} (tenant_id, id) ON UPDATE RESTRICT ON DELETE CASCADE NOT VALID`,
			],
			"sharing_owner:0:foreign_key_mismatch",
		],
		[
			"a NOT ENFORCED control foreign key (PostgreSQL 18)",
			(n) => [
				`ALTER TABLE ${C(n, "hierarchy_link")} DROP CONSTRAINT ${q(`${CONTROL_PREFIX}_hierarchy_link_parent_fk`)}`,
				`ALTER TABLE ${C(n, "hierarchy_link")} ADD CONSTRAINT ${q(`${CONTROL_PREFIX}_hierarchy_link_parent_fk`)} FOREIGN KEY (tenant_id, parent_type, parent_id) REFERENCES ${C(n, "hierarchy_link")} (tenant_id, resource_type, resource_id) ON UPDATE RESTRICT ON DELETE RESTRICT NOT ENFORCED`,
			],
			"control_link:-:foreign_key_mismatch",
		],
		[
			"a deferrable family foreign key",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_member")} ALTER CONSTRAINT rb_f00_rolebook_member_resource_fk DEFERRABLE INITIALLY DEFERRED`,
			],
			"sharing_member:0:foreign_key_mismatch",
		],
		[
			"a family foreign key to another family's resource",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_idempotency")} DROP CONSTRAINT rb_f00_rolebook_idempotency_resource_fk`,
				`CREATE TABLE ${q(n.resource)}.other (tenant_id uuid NOT NULL, id text NOT NULL, PRIMARY KEY (tenant_id, id))`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_idempotency")} ADD CONSTRAINT rb_f00_rolebook_idempotency_resource_fk FOREIGN KEY (tenant_id, resource_id) REFERENCES ${q(n.resource)}.other (tenant_id, id) ON UPDATE RESTRICT ON DELETE CASCADE`,
			],
			"sharing_idempotency:0:foreign_key_mismatch",
		],
		[
			"a weakened CHECK",
			(n) => [
				`ALTER TABLE ${S(n, "rolebook_access_delivery_origin")} DROP CONSTRAINT rolebook_access_delivery_origin_epoch_check`,
				`ALTER TABLE ${S(n, "rolebook_access_delivery_origin")} ADD CONSTRAINT rolebook_access_delivery_origin_epoch_check CHECK (epoch >= 0)`,
			],
			"access_delivery_origin:-:check_mismatch",
		],
		[
			"a NOT VALID CHECK",
			(n) => [
				`ALTER TABLE ${S(n, "rb_f00_rolebook_invitation")} DROP CONSTRAINT rb_f00_rolebook_invitation_check`,
				`ALTER TABLE ${S(n, "rb_f00_rolebook_invitation")} ADD CONSTRAINT rb_f00_rolebook_invitation_check CHECK ((recipient_email IS NOT NULL AND recipient_subject_type IS NULL AND recipient_subject_id IS NULL) OR (recipient_email IS NULL AND recipient_subject_type IS NOT NULL AND recipient_subject_id IS NOT NULL)) NOT VALID`,
			],
			"sharing_invitation:0:check_mismatch",
		],
		[
			"an extra CHECK",
			(n) => [`ALTER TABLE ${C(n, "hierarchy_link")} ADD CHECK (tenant_id <> '')`],
			"control_link:-:check_mismatch",
		],
		[
			"a missing control trigger",
			(n) => [
				`DROP TRIGGER ${q(`${CONTROL_PREFIX}_policy_issuer_refuse_update`)} ON ${C(n, "policy_issuer")}`,
			],
			"control_policyIssuer:-:trigger_mismatch",
		],
		[
			"a disabled control trigger",
			(n) => [
				`ALTER TABLE ${C(n, "control_receipt")} DISABLE TRIGGER ${q(`${CONTROL_PREFIX}_control_receipt_refuse_update`)}`,
			],
			"control_controlReceipt:-:trigger_mismatch",
		],
		[
			"a replica-only binding trigger",
			(n) => [
				`ALTER TABLE ${S(n, "rolebook_sharing_descriptor_binding")} ENABLE REPLICA TRIGGER rolebook_binding_profile_immutable`,
			],
			"sharing_descriptor_binding:-:trigger_mismatch",
		],
		[
			"an extra trigger on a Sharing table",
			(n) => [
				`CREATE FUNCTION ${q(n.sharing)}.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
				`CREATE TRIGGER extra BEFORE INSERT ON ${S(n, "rb_f01_rolebook_audit")} FOR EACH ROW EXECUTE FUNCTION ${q(n.sharing)}.noop()`,
			],
			"sharing_audit:1:trigger_mismatch",
		],
	];
	test.each(cases)("%s", async (_name, change, expected) => {
		const fixture = await migrated(2);
		for (const sql of change(fixture.names)) await admin.query(sql);
		expect(await reason(fixture)).toBe(expected);
	});

	test("a reversed-only resource key, and the first refusal in total order wins", async () => {
		const fixture = await migrated(2, (n, index) => {
			const f = family(n, index);
			return `CREATE TABLE ${q(f.schema)}.${q(f.table)} (tenant_id uuid NOT NULL, id ${f.resourceSqlType} NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`;
		});
		const n = fixture.names;
		// The adapters' foreign keys need the pair key; replace it with the reversed one afterwards.
		for (const table of ["owner", "member", "invitation", "idempotency"])
			await admin.query(
				`ALTER TABLE ${S(n, `rb_f01_rolebook_${table}`)} DROP CONSTRAINT ${q(`rb_f01_rolebook_${table}_resource_fk`)}`,
			);
		await admin.query(`ALTER TABLE ${R(n, 1)} DROP CONSTRAINT ${q("BetaItems_pkey")}`);
		await admin.query(`ALTER TABLE ${R(n, 1)} ADD PRIMARY KEY (id, tenant_id)`);
		expect(await reason(fixture)).toBe("resource:1:resource_key_mismatch");
		await admin.query(`DROP TABLE ${S(n, "rb_f00_rolebook_import_receipt")}`);
		expect(await reason(fixture)).toBe("sharing_importReceipt:0:relation_missing");
		await admin.query(`DROP TABLE ${C(n, "group_edge")}`);
		expect(await reason(fixture)).toBe("control_groupEdge:-:relation_missing");
	});
});

describePg("accepted variations", () => {
	test("an alternate unique resource key, the canonical key, unrelated resource objects", async () => {
		const fixture = await migrated(2, (n, index) => {
			const f = family(n, index);
			return index === 0
				? `CREATE TABLE ${q(f.schema)}.${q(f.table)} (row_id bigint PRIMARY KEY, tenant_id uuid NOT NULL, id text NOT NULL, version text NOT NULL, UNIQUE (tenant_id, id))`
				: `CREATE TABLE ${q(f.schema)}.${q(f.table)} (tenant_id uuid NOT NULL, id ${f.resourceSqlType} NOT NULL, version text NOT NULL)`;
		});
		const n = fixture.names;
		expect(await reason(fixture)).toBe("match");
		await admin.query(
			`CREATE FUNCTION ${q(n.resource)}.app() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
		);
		await admin.query(
			`CREATE TRIGGER app BEFORE UPDATE ON ${R(n, 0)} FOR EACH ROW EXECUTE FUNCTION ${q(n.resource)}.app()`,
		);
		await admin.query(`ALTER TABLE ${R(n, 0)} ADD COLUMN title text COLLATE "C" DEFAULT 'x'`);
		await admin.query(
			`CREATE UNIQUE INDEX title_key ON ${R(n, 0)} (title DESC) WHERE title IS NOT NULL`,
		);
		await admin.query(`CREATE INDEX plain ON ${S(n, "rb_f00_rolebook_audit")} (actor_id)`);
		expect(await reason(fixture)).toBe("match");
	});

	test("rows are never read: populated tables match the same way", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		await admin.query(`INSERT INTO ${R(n, 0)} (tenant_id, id, version) VALUES ($1, 'r1', 'v1')`, [
			TENANT,
		]);
		const pool = poolFor([n.sharing]);
		const log = record(pool);
		expect(await reason(fixture, inspector(n, 1), pool)).toBe("match");
		for (const sql of log.filter((statement) => statement.startsWith("SELECT")))
			expect(sql).not.toMatch(
				new RegExp(`FROM (ONLY )?"(${n.sharing}|${n.control}|${n.resource})"`),
			);
	});
});

describePg("search_path", () => {
	test("caller operators earlier on the path change nothing", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		const evil = await schema("rbev");
		for (const sql of [
			`CREATE FUNCTION ${q(evil)}.yes(text, text) RETURNS boolean LANGUAGE sql AS 'SELECT true'`,
			`CREATE FUNCTION ${q(evil)}.yes_oid(oid, oid) RETURNS boolean LANGUAGE sql AS 'SELECT true'`,
			`CREATE FUNCTION ${q(evil)}.yes_name(name, name) RETURNS boolean LANGUAGE sql AS 'SELECT true'`,
			`CREATE OPERATOR ${q(evil)}.= (LEFTARG = text, RIGHTARG = text, FUNCTION = ${q(evil)}.yes)`,
			`CREATE OPERATOR ${q(evil)}.= (LEFTARG = oid, RIGHTARG = oid, FUNCTION = ${q(evil)}.yes_oid)`,
			`CREATE OPERATOR ${q(evil)}.= (LEFTARG = name, RIGHTARG = name, FUNCTION = ${q(evil)}.yes_name)`,
		])
			await admin.query(sql);
		const poisoned = poolFor([evil, "pg_catalog", n.sharing]);
		expect(await reason(fixture, inspector(n), poisoned)).toBe("match");
		await admin.query(`DROP TABLE ${S(n, "rb_f01_rolebook_lifecycle")}`);
		expect(await reason(fixture, inspector(n), poisoned)).toBe(
			"sharing_lifecycle:1:relation_missing",
		);
	});

	test("a same-named non-built-in default renders like the built-in one and is refused", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		const evil = await schema("rbev");
		await admin.query(
			`CREATE FUNCTION ${q(evil)}.gen_random_uuid() RETURNS uuid LANGUAGE sql AS 'SELECT pg_catalog.gen_random_uuid()'`,
		);
		await admin.query(
			`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ALTER COLUMN incarnation_id SET DEFAULT (${q(evil)}.gen_random_uuid())::text`,
		);
		const poisoned = poolFor([evil, "pg_catalog", n.sharing]);
		// Under this path the deparser renders it exactly like the expected built-in default.
		const client = await poisoned.connect();
		try {
			const { rows } = await client.query(
				`SELECT pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS e FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) d.adrelid AND a.attnum OPERATOR(pg_catalog.=) d.adnum WHERE d.adrelid OPERATOR(pg_catalog.=) $1::pg_catalog.regclass AND a.attname OPERATOR(pg_catalog.=) 'incarnation_id'`,
				[`${q(n.sharing)}.rb_f00_rolebook_owner`],
			);
			expect(rows[0].e).toBe("(gen_random_uuid())::text");
		} finally {
			client.release();
		}
		expect(await reason(fixture, inspector(n, 1), poisoned)).toBe(
			"sharing_owner:0:default_mismatch",
		);
		expect(await reason(fixture, inspector(n, 1))).toBe("sharing_owner:0:default_mismatch");
	});

	test("bare-name resolution: absent from the path, or shadowed by a namesake", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		const control = poolFor([n.control]);
		expect(await reason(fixture, inspector(n, 1), control)).toBe(
			"sharing_descriptor_binding:-:resolution_mismatch",
		);
		const shadow = await schema("rbsh");
		await admin.query(`CREATE TABLE ${q(shadow)}.rb_f00_rolebook_member (a int)`);
		const shadowed = poolFor([shadow, n.sharing]);
		expect(await reason(fixture, inspector(n, 1), shadowed)).toBe(
			"sharing_member:0:resolution_mismatch",
		);
	});
});

describePg("privileges under restricted roles", () => {
	const SKIP = !SETUP_CAPS.createrole;

	async function as(fixture: Fixture, grants: (n: Names, role: string) => readonly string[]) {
		const n = fixture.names;
		const role = await createScratchRole(`rbstr_r_${id()}`, n.sharing);
		roles.push({
			drop: async (owner) => {
				for (const name of [n.control, n.resource, n.mixed])
					await owner.query(
						`REVOKE ALL ON ALL TABLES IN SCHEMA ${q(name)} FROM ${q(role.name)}; REVOKE ALL ON SCHEMA ${q(name)} FROM ${q(role.name)}`,
					);
				await role.drop(owner);
			},
		});
		for (const sql of grants(n, q(role.name))) await admin.query(sql);
		return poolFor([n.sharing], [`-c role=${role.name}`]);
	}

	const all = (n: Names, role: string, except: readonly string[] = []) => [
		...Object.values(n).map((name) => `GRANT USAGE ON SCHEMA ${q(name)} TO ${role}`),
		...Object.values(n).map((name) => `GRANT SELECT ON ALL TABLES IN SCHEMA ${q(name)} TO ${role}`),
		...except.map((table) => `REVOKE SELECT ON ${table} FROM ${role}`),
	];

	test.skipIf(SKIP)(
		"USAGE and SELECT suffice; each missing privilege is privilege_missing",
		async () => {
			const fixture = await migrated(1);
			const n = fixture.names;
			const { rows: columns } = await admin.query(
				"SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) AS list FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped",
				[`${q(n.sharing)}.rb_f00_rolebook_audit`],
			);
			const AUDIT_COLUMNS = columns[0].list as string;
			const one = inspector(n, 1);
			const reader = await as(fixture, (names, role) => all(names, role));
			const { rows } = await reader.query(
				"SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
			);
			expect(rows[0].rolsuper).toBe(false);
			expect(await reason(fixture, one, reader)).toBe("match");
			const audit = S(n, "rb_f00_rolebook_audit");
			const cases: [(names: Names, role: string) => readonly string[], string][] = [
				[
					(names, role) =>
						all(names, role).filter((sql) => !sql.includes(`USAGE ON SCHEMA ${q(names.control)}`)),
					"control_descriptorProfile:-:privilege_missing",
				],
				[
					(names, role) => all(names, role, [C(names, "group_node")]),
					"control_groupNode:-:privilege_missing",
				],
				// UPDATE permits the lock, but neither tableoid nor any column.
				[
					(names, role) => [...all(names, role, [audit]), `GRANT UPDATE ON ${audit} TO ${role}`],
					"sharing_audit:0:privilege_missing",
				],
				// Every column readable and the lock permitted, but column grants never reach tableoid.
				[
					(names, role) => [
						...all(names, role, [audit]),
						`GRANT UPDATE ON ${audit} TO ${role}`,
						`GRANT SELECT (${AUDIT_COLUMNS}) ON ${audit} TO ${role}`,
					],
					"sharing_audit:0:privilege_missing",
				],
				[(names, role) => all(names, role, [R(names, 0)]), "resource:0:privilege_missing"],
			];
			for (const [grants, expected] of cases)
				expect(await reason(fixture, one, await as(fixture, grants))).toBe(expected);
			// An earlier relation's missing privilege wins over a later relation's row security.
			await admin.query(
				`ALTER TABLE ${S(n, "rb_f00_rolebook_import_receipt")} ENABLE ROW LEVEL SECURITY`,
			);
			expect(await reason(fixture, one, reader)).toBe(
				"sharing_importReceipt:0:relation_incompatible",
			);
			expect(
				await reason(
					fixture,
					one,
					await as(fixture, (names, role) => [
						...all(names, role, [audit]),
						`GRANT UPDATE ON ${audit} TO ${role}`,
					]),
				),
			).toBe("sharing_audit:0:privilege_missing");
		},
	);
});

type Answer = Record<string, unknown>;
const IDENTITY = (sql: string) =>
	sql.startsWith("SELECT r.o::pg_catalog.text AS ordinal,\n\tc.oid");
const CONSTRAINTS = (sql: string) => sql.startsWith("SELECT k.oid::pg_catalog.text AS oid,");
const COLUMNS = (sql: string) => sql.startsWith("SELECT a.attrelid::pg_catalog.text AS relation,");
const TRIGGERS = (sql: string) => sql.startsWith("SELECT t.tgrelid::pg_catalog.text AS relation,");
const LOCKS = (sql: string) =>
	sql.startsWith("SELECT l.relation::pg_catalog.text AS oid\nFROM pg_catalog.pg_locks l");

describePg("ownership, locking and concurrent changes", () => {
	const unavailable = new ConsistencyUnavailableError("dependency_unavailable");

	test("a held conflicting lock times out as a thrown failure, then nothing is left", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		const holder = await admin.connect();
		try {
			await holder.query("BEGIN");
			await holder.query(`LOCK TABLE ${C(n, "group_graph")} IN ACCESS EXCLUSIVE MODE`);
			const thrown = await inspector(n, 1)
				.inspect(fixture.pool as unknown as BindingPgPool)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect((thrown as { code?: unknown }).code).toBe("55P03");
		} finally {
			await holder.query("ROLLBACK");
			holder.release();
		}
		expect(await reason(fixture, inspector(n, 1))).toBe("match");
	});

	/**
	 * Swap the Sharing schema for a replacement holding only copies of the two shared registries,
	 * committed by a second connection just before the first statement `at` matches; `during`
	 * runs while the swap is in place. Afterwards the swap is undone and a plain inspection
	 * matches again.
	 */
	async function raced(
		at: (sql: string) => boolean,
		during: (n: Names) => Promise<void> = async () => {},
		fill: (n: Names, replacement: string) => Promise<void> = async (n, replacement) => {
			for (const table of [
				"rolebook_sharing_descriptor_binding",
				"rolebook_access_delivery_origin",
			])
				await admin.query(
					`CREATE TABLE ${q(replacement)}.${q(table)} (LIKE ${S(n, table)} INCLUDING ALL)`,
				);
		},
	) {
		const fixture = await migrated(1);
		const n = fixture.names;
		const replacement = await schema("rbrp");
		await fill(n, replacement);
		const previous = `${n.sharing}_p`;
		schemas.push(previous);
		const rename = (from: string, to: string) => `ALTER SCHEMA ${q(from)} RENAME TO ${q(to)}`;
		const pool = poolFor([n.sharing]);
		let fired = false;
		record(pool, async (sql) => {
			if (fired || !at(sql)) return;
			fired = true;
			await admin.query(
				`BEGIN; ${rename(n.sharing, previous)}; ${rename(replacement, n.sharing)}; COMMIT`,
			);
		});
		const thrown = await inspector(n, 1)
			.inspect(pool as unknown as BindingPgPool)
			.then(
				(result) => result,
				(error: unknown) => error,
			);
		expect(fired).toBe(true);
		await during(n);
		await admin.query(
			`BEGIN; ${rename(n.sharing, replacement)}; ${rename(previous, n.sharing)}; COMMIT`,
		);
		expect(await reason(fixture, inspector(n, 1))).toBe("match");
		return thrown;
	}

	test("between the locks and the identity read: the names no longer denote the locked tables", async () => {
		const thrown = await raced((sql) =>
			sql.startsWith("SELECT r.o::pg_catalog.text AS ordinal,\n\tc.oid"),
		);
		expect(thrown).toEqual(unavailable);
	});

	test("after the identity snapshot: a swap is outside this transaction, seen by the next", async () => {
		// The swap commits just before the final resolution. `to_regclass` resolves with NoLock
		// through this backend's catalog caches, which it refreshes only when it processes the
		// invalidation messages the swap sent (at a lock acquisition or a new transaction, not at a
		// NoLock lookup), so here the final resolution still agrees with the snapshot's OIDs. This
		// is an observation of this sequence, not a guarantee: the inspection promises no namespace
		// stability across concurrent DDL, and its match describes only this transaction. The next
		// inspection, in a fresh transaction, sees the swap. Later phases bind their reads to the
		// verified relations (1B.2d.3) and a writer fences namespace changes (1B.2f).
		const thrown = await raced(
			(sql) =>
				sql.startsWith("SELECT r.o::pg_catalog.text AS ordinal,\n\tpg_catalog.to_regclass(r.q)"),
			async (n) => {
				// A refused lock aborts the transaction: lock-phase refusals precede every shape check.
				expect(await reason({ names: n, pool: poolFor([n.sharing]), count: 1 })).toBe(
					"sharing_owner:0:relation_missing",
				);
			},
		);
		expect(thrown).toStrictEqual({ structureMatches: true });
	});

	test("locked views whose backing tables are swapped in before the identity read throw on extra locks", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		const { rows: tables } = await admin.query(
			"SELECT c.relname, c.oid::text AS oid FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 AND c.relkind = 'r' ORDER BY 1",
			[n.sharing],
		);
		expect(tables).toHaveLength(10);
		const backingOids = new Set(tables.map((row) => row.oid as string));

		const views = await schema("rbrv");
		for (const { relname } of tables)
			await admin.query(`CREATE VIEW ${q(views)}.${q(relname)} AS SELECT * FROM ${S(n, relname)}`);
		const { rows: viewRows } = await admin.query(
			"SELECT c.oid::text AS oid FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 AND c.relkind = 'v' ORDER BY 1",
			[views],
		);
		expect(viewRows).toHaveLength(10);
		const viewOids = new Set(viewRows.map((row) => row.oid as string));

		const backing = `${n.sharing}_b`;
		schemas.push(backing);
		const rename = (from: string, to: string) => `ALTER SCHEMA ${q(from)} RENAME TO ${q(to)}`;
		// Commit views under the planned Sharing names; LOCK TABLE ONLY on a view recursively locks
		// its backing table in `backing`.
		await admin.query(`BEGIN; ${rename(n.sharing, backing)}; ${rename(views, n.sharing)}; COMMIT`);

		const pool = poolFor([n.sharing]);
		const seen: { readonly sql: string; readonly rows: readonly Answer[] }[] = [];
		let swapped = false;
		pool.on("connect", (client) => {
			const patched = client as unknown as {
				query: (...values: unknown[]) => Promise<{ readonly rows?: readonly Answer[] }>;
			};
			const original = patched.query.bind(client);
			patched.query = async (...values: unknown[]) => {
				const sql = typeof values[0] === "string" ? values[0] : "";
				if (!swapped && IDENTITY(sql)) {
					swapped = true;
					// Restore the already-locked ordinary backing tables under the planned Sharing names.
					await admin.query(
						`BEGIN; ${rename(n.sharing, views)}; ${rename(backing, n.sharing)}; COMMIT`,
					);
				}
				const result = await original(...values);
				seen.push({ sql, rows: (result.rows ?? []).map((row) => ({ ...row })) });
				return result;
			};
		});

		let thrown: unknown;
		try {
			thrown = await inspector(n, 1)
				.inspect(pool as unknown as BindingPgPool)
				.then(
					(result) => result,
					(error: unknown) => error,
				);
		} finally {
			if (!swapped)
				await admin
					.query(`BEGIN; ${rename(n.sharing, views)}; ${rename(backing, n.sharing)}; COMMIT`)
					.catch(() => {});
		}

		expect(swapped).toBe(true);
		expect(thrown).toEqual(unavailable);
		const identityQueries = seen.filter(({ sql }) => IDENTITY(sql));
		expect(identityQueries).toHaveLength(1);
		const identityRows = identityQueries[0]?.rows ?? [];
		expect(identityRows).toHaveLength(27);
		for (const row of identityRows) {
			expect(row.kind).toBe("r");
			expect(row.locked).toBe(true);
			expect(row.qualified).toBe(row.oid);
		}
		const verifiedOids = new Set(identityRows.map((row) => row.oid as string));
		expect(verifiedOids.size).toBe(27);
		for (const oid of backingOids) expect(verifiedOids.has(oid)).toBe(true);
		for (const oid of viewOids) expect(verifiedOids.has(oid)).toBe(false);

		const lockQueries = seen.filter(({ sql }) => LOCKS(sql));
		expect(lockQueries).toHaveLength(1);
		const lockOids = new Set((lockQueries[0]?.rows ?? []).map((row) => row.oid as string));
		expect(lockOids).toEqual(new Set([...verifiedOids, ...viewOids]));
		expect(seen.some(({ sql }) => COLUMNS(sql) || CONSTRAINTS(sql) || TRIGGERS(sql))).toBe(false);
		expect(await reason(fixture, inspector(n, 1))).toBe("match");
	});

	test("refused pools and frozen inspectors", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		const inspection = inspector(n, 1);
		expect(Object.keys(inspection).sort()).toEqual(["dialect", "inspect", "mode"]);
		expect(Object.isFrozen(inspection)).toBe(true);
		expect(inspection.dialect).toBe("postgres");
		for (const value of [null, {}, new Proxy(fixture.pool, {})])
			await expect(inspection.inspect(value as never)).rejects.toBeInstanceOf(TypeError);
		await admin.query(`CREATE TABLE ${q(n.sharing)}."sentinel_secret" (a int)`);
		await admin.query(`DROP TABLE ${S(n, "rb_f00_rolebook_owner")}`);
		const refused = await inspection.inspect(fixture.pool as unknown as BindingPgPool);
		expect(refused).toStrictEqual({
			structureMatches: false,
			relation: "sharing_owner",
			familyIndex: 0,
			reason: "relation_missing",
		});
		expect(JSON.stringify(refused)).not.toContain(n.sharing);
	});
});

// ---------------------------------------------------------------------------------------------
// Round 2
// ---------------------------------------------------------------------------------------------

/**
 * The fixed plan run in the test's own SERIALIZABLE transaction (always rolled back) through a
 * statement function that may rewrite a statement's text (`rewrite`) and its answer (`answer`).
 * The label, or the reason of a thrown `ConsistencyUnavailableError`; every answer is kept.
 */
async function projected(
	fixture: Fixture,
	answer: (sql: string, rows: Answer[]) => Answer[] = (_sql, rows) => rows,
	rewrite: (sql: string) => string = (sql) => sql,
	pool: pg.Pool = fixture.pool,
) {
	const plan = planStructureInspection(
		captureBinding(options(fixture.names, fixture.count), context(fixture.names)),
	);
	const seen: { readonly sql: string; readonly rows: readonly Answer[] }[] = [];
	const client = await pool.connect();
	try {
		await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE");
		const query = async (sql: string, values: readonly string[]) => {
			const { rows } = await client.query(rewrite(sql), [...values]);
			const out = answer(
				sql,
				(rows as Answer[]).map((row) => ({ ...row })),
			);
			seen.push({ sql, rows: out });
			return out as Row[];
		};
		let result: string;
		try {
			result = label(await plan.postgres(query));
		} catch (error) {
			if (!(error instanceof ConsistencyUnavailableError)) throw error;
			result = error.reason;
		}
		return { result, seen };
	} finally {
		await client.query("ROLLBACK");
		client.release();
	}
}

const oidOf = async (qualified: string) =>
	(await admin.query("SELECT $1::regclass::oid::text AS oid", [qualified])).rows[0].oid as string;
const constraintOid = async (name: string, schemaName: string) =>
	(
		await admin.query(
			"SELECT k.oid::text AS oid FROM pg_constraint k JOIN pg_namespace s ON s.oid = k.connamespace WHERE k.conname = $1 AND s.nspname = $2",
			[name, schemaName],
		)
	).rows[0].oid as string;

describePg("foreign keys: referenced columns, supporting index and equality operators", () => {
	test("a same-parent foreign key to other columns", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		await admin.query(`ALTER TABLE ${R(n, 0)} ADD COLUMN alt text NOT NULL DEFAULT 'x'`);
		await admin.query(`ALTER TABLE ${R(n, 0)} ADD CONSTRAINT alt_key UNIQUE (tenant_id, alt)`);
		await admin.query(
			`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} DROP CONSTRAINT rb_f00_rolebook_owner_resource_fk`,
		);
		await admin.query(
			`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ADD CONSTRAINT rb_f00_rolebook_owner_resource_fk FOREIGN KEY (tenant_id, resource_id) REFERENCES ${R(n, 0)} (tenant_id, alt) ON UPDATE RESTRICT ON DELETE CASCADE`,
		);
		expect(await reason(fixture)).toBe("sharing_owner:0:foreign_key_mismatch");
	});

	test("a parent's reversed INCLUDE unique index as conindid, beside its exact key, matches", async () => {
		const fixture = await migrated(2, (n, index) => {
			const f = family(n, index);
			const table = `${q(f.schema)}.${q(f.table)}`;
			return index === 0
				? `CREATE TABLE ${table} (tenant_id uuid NOT NULL, id text NOT NULL, version text NOT NULL, CONSTRAINT reversed_key UNIQUE (id, tenant_id) INCLUDE (version));
CREATE UNIQUE INDEX ordered_key ON ${table} (tenant_id, id)`
				: `CREATE TABLE ${table} (tenant_id uuid NOT NULL, id ${f.resourceSqlType} NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`;
		});
		const n = fixture.names;
		// PostgreSQL chose the earlier, reversed INCLUDE index for every family foreign key.
		const { rows } = await admin.query(
			`SELECT k.conname, k.conindid::regclass::text AS index FROM pg_constraint k WHERE k.confrelid = $1::regclass ORDER BY 1`,
			[R(n, 0)],
		);
		expect(rows.map((row) => row.index)).toEqual(Array(4).fill(`${n.resource}.reversed_key`));
		expect(await reason(fixture)).toBe("match");
	});

	test("an INCLUDE-only resource key is refused even though the foreign keys use it", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		const tables = ["owner", "member", "invitation", "idempotency"];
		for (const table of tables)
			await admin.query(
				`ALTER TABLE ${S(n, `rb_f00_rolebook_${table}`)} DROP CONSTRAINT rb_f00_rolebook_${table}_resource_fk`,
			);
		await admin.query(`ALTER TABLE ${R(n, 0)} DROP CONSTRAINT f00s_pkey`);
		await admin.query(
			`ALTER TABLE ${R(n, 0)} ADD CONSTRAINT covering UNIQUE (tenant_id, id) INCLUDE (version)`,
		);
		for (const table of tables)
			await admin.query(
				`ALTER TABLE ${S(n, `rb_f00_rolebook_${table}`)} ADD CONSTRAINT rb_f00_rolebook_${table}_resource_fk FOREIGN KEY (tenant_id, resource_id) REFERENCES ${R(n, 0)} (tenant_id, id) ON UPDATE RESTRICT ON DELETE CASCADE`,
			);
		expect(await reason(fixture)).toBe("resource:0:resource_key_mismatch");
	});

	test("projected: the referenced columns and the supporting index", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		await admin.query(`CREATE INDEX plain_pair ON ${R(n, 0)} (tenant_id, id)`);
		await admin.query(`CREATE UNIQUE INDEX wide_key ON ${R(n, 0)} (tenant_id, id, version)`);
		await admin.query(
			`CREATE UNIQUE INDEX partial_key ON ${R(n, 0)} (tenant_id, id) WHERE version <> ''`,
		);
		const fk = await constraintOid("rb_f00_rolebook_owner_resource_fk", n.sharing);
		const ownerPk = await oidOf(
			`${S(n, "rb_f00_rolebook_owner")}_pkey`.replace(`"_pkey`, `_pkey"`),
		);
		const onFk = (change: Answer) => (sql: string, rows: Answer[]) =>
			CONSTRAINTS(sql) ? rows.map((row) => (row.oid === fk ? { ...row, ...change } : row)) : rows;
		expect((await projected(fixture)).result).toBe("match");
		for (const change of [
			{ index: "0" },
			{ index: ownerPk },
			{ index: await oidOf(`${q(n.resource)}.plain_pair`) },
			{ index: await oidOf(`${q(n.resource)}.wide_key`) },
			{ index: await oidOf(`${q(n.resource)}.partial_key`) },
			{ foreign_keys: "2 1" },
			{ foreign_keys: "1" },
			{ foreign_keys: "1 2 3" },
			{ builtin_equality: false },
		])
			expect([change, (await projected(fixture, onFk(change))).result]).toEqual([
				change,
				"sharing_owner:0:foreign_key_mismatch",
			]);
	});

	test("rewritten catalog: wrong-width, missing, foreign or wrongly typed equality operators", async () => {
		const fixture = await migrated(2);
		const target = "rb_f00_rolebook_owner_resource_fk";
		const columns = `oid, conname, conrelid, contype, condeferrable, condeferred, convalidated, conenforced, conperiod, conislocal, conkey, confkey, confrelid, confupdtype, confdeltype, confmatchtype, conindid, confdelsetcols, conbin`;
		const swap = (op: string) =>
			`ARRAY(SELECT n.oid FROM pg_catalog.unnest(c.${op}) WITH ORDINALITY AS u(op, i) JOIN pg_catalog.pg_operator e ON e.oid OPERATOR(pg_catalog.=) u.op JOIN pg_catalog.pg_operator n ON n.oprname OPERATOR(pg_catalog.=) '<>' AND n.oprleft OPERATOR(pg_catalog.=) e.oprleft AND n.oprright OPERATOR(pg_catalog.=) e.oprright AND n.oprnamespace OPERATOR(pg_catalog.=) e.oprnamespace ORDER BY u.i)`;
		const source = (pf: string, pp = "c.conppeqop", ff = "c.conffeqop") =>
			`FROM (SELECT ${columns},
	CASE WHEN c.conname OPERATOR(pg_catalog.=) '${target}' THEN ${pf} ELSE c.conpfeqop END AS conpfeqop,
	CASE WHEN c.conname OPERATOR(pg_catalog.=) '${target}' THEN ${pp} ELSE c.conppeqop END AS conppeqop,
	CASE WHEN c.conname OPERATOR(pg_catalog.=) '${target}' THEN ${ff} ELSE c.conffeqop END AS conffeqop
	FROM pg_catalog.pg_constraint c) k`;
		const rewritten = (from: string) => (sql: string) =>
			CONSTRAINTS(sql) ? sql.replace("FROM pg_catalog.pg_constraint k\n", `${from}\n`) : sql;
		const run = async (from: string) => {
			const { result, seen } = await projected(fixture, undefined, rewritten(from));
			expect(seen.some(({ sql }) => CONSTRAINTS(sql))).toBe(true);
			return result;
		};
		// The rewritten source itself changes nothing.
		expect(await run(source("c.conpfeqop"))).toBe("match");
		const mismatch = "sharing_owner:0:foreign_key_mismatch";
		for (const from of [
			source("c.conpfeqop[1:1]"),
			source("pg_catalog.array_append(c.conpfeqop, c.conpfeqop[1])"),
			source("NULL::pg_catalog.oid[]"),
			source("c.conpfeqop", "NULL::pg_catalog.oid[]"),
			source("c.conpfeqop", "c.conppeqop", "c.conffeqop[2:2]"),
			source("ARRAY[c.conpfeqop[1], 0::pg_catalog.oid]"),
			source(swap("conpfeqop")),
			source("c.conpfeqop", swap("conppeqop")),
			source("c.conpfeqop", "c.conppeqop", swap("conffeqop")),
			// The built-in `=`, but of another type at every position.
			source(
				"ARRAY['pg_catalog.=(pg_catalog.name, pg_catalog.name)'::pg_catalog.regoperator::pg_catalog.oid, 'pg_catalog.=(pg_catalog.name, pg_catalog.name)'::pg_catalog.regoperator::pg_catalog.oid]",
			),
			// Each array of the other side's types: the uuid `=` where the text one belongs.
			source("pg_catalog.array_reverse(c.conpfeqop)"),
		])
			expect([from, await run(from)]).toEqual([from, mismatch]);
	});
});

describePg("foreign dependencies are never deparsed", () => {
	test("a default and a CHECK reaching another schema: refused, their expressions projected NULL", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		const evil = await schema("rbev");
		await admin.query(
			`CREATE FUNCTION ${q(evil)}.gen_random_uuid() RETURNS uuid LANGUAGE sql AS 'SELECT pg_catalog.gen_random_uuid()'`,
		);
		await admin.query(
			`CREATE FUNCTION ${q(evil)}.ok(bigint) RETURNS boolean IMMUTABLE LANGUAGE sql AS 'SELECT true'`,
		);
		await admin.query(
			`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ALTER COLUMN incarnation_id SET DEFAULT (${q(evil)}.gen_random_uuid())::text`,
		);
		const defaults = await projected(fixture);
		expect(defaults.result).toBe("sharing_owner:0:default_mismatch");
		const owner = await oidOf(S(n, "rb_f00_rolebook_owner"));
		const column = defaults.seen
			.filter(({ sql }) => COLUMNS(sql))
			.flatMap(({ rows }) => rows)
			.find((row) => row.relation === owner && row.name === "incarnation_id");
		expect(column).toMatchObject({ has_default: true, default_expr: null, default_foreign: true });
		// Every other owned default was deparsed.
		const deparsed = defaults.seen
			.filter(({ sql }) => COLUMNS(sql))
			.flatMap(({ rows }) => rows)
			.filter((row) => row.has_default === true && row.default_foreign === false);
		expect(deparsed.length).toBeGreaterThan(0);
		expect(deparsed.every((row) => typeof row.default_expr === "string")).toBe(true);

		await admin.query(
			`ALTER TABLE ${S(n, "rb_f00_rolebook_owner")} ALTER COLUMN incarnation_id SET DEFAULT (gen_random_uuid())::text`,
		);
		expect((await projected(fixture)).result).toBe("match");
		await admin.query(
			`ALTER TABLE ${S(n, "rolebook_access_delivery_origin")} DROP CONSTRAINT rolebook_access_delivery_origin_epoch_check`,
		);
		await admin.query(
			`ALTER TABLE ${S(n, "rolebook_access_delivery_origin")} ADD CONSTRAINT rolebook_access_delivery_origin_epoch_check CHECK (${q(evil)}.ok(epoch))`,
		);
		const checks = await projected(fixture);
		expect(checks.result).toBe("access_delivery_origin:-:check_mismatch");
		const check = checks.seen
			.filter(({ sql }) => CONSTRAINTS(sql))
			.flatMap(({ rows }) => rows)
			.filter((row) => row.type === "c" && row.check_foreign === true);
		expect(check).toHaveLength(1);
		expect(check[0]?.check_expr).toBeNull();
	});
});

describePg("refusal precedence", () => {
	test("each relation is checked completely before the next", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		// A later relation's row security, and an earlier relation's extra column: the earlier wins.
		await admin.query(`ALTER TABLE ${S(n, "rb_f00_rolebook_member")} ENABLE ROW LEVEL SECURITY`);
		expect(await reason(fixture)).toBe("sharing_member:0:relation_incompatible");
		await admin.query(`ALTER TABLE ${C(n, "hierarchy_link")} ADD COLUMN extra text`);
		expect(await reason(fixture)).toBe("control_link:-:column_mismatch");
		// A later stationary view (no extra locks) behind it changes nothing.
		await admin.query(`DROP TABLE ${S(n, "rb_f01_rolebook_lifecycle")}`);
		await admin.query(`CREATE VIEW ${S(n, "rb_f01_rolebook_lifecycle")} AS SELECT 1 AS a`);
		expect(await reason(fixture)).toBe("control_link:-:column_mismatch");
		// An earlier resolution defect wins over both.
		const outside = poolFor([n.control]);
		expect(await reason(fixture, inspector(n), outside)).toBe(
			"sharing_descriptor_binding:-:resolution_mismatch",
		);
		await admin.query(`ALTER TABLE ${C(n, "hierarchy_link")} DROP COLUMN extra`);
		await admin.query(`ALTER TABLE ${S(n, "rb_f00_rolebook_member")} DISABLE ROW LEVEL SECURITY`);
		expect(await reason(fixture)).toBe("sharing_lifecycle:1:relation_incompatible");
	});

	test("a view reading an unplanned table throws, even beside earlier structural defects", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		await admin.query(`CREATE TABLE ${q(n.resource)}.backing (a int)`);
		await admin.query(`DROP TABLE ${S(n, "rb_f01_rolebook_lifecycle")}`);
		await admin.query(
			`CREATE VIEW ${S(n, "rb_f01_rolebook_lifecycle")} AS SELECT a FROM ${q(n.resource)}.backing`,
		);
		const thrown = await inspector(n)
			.inspect(fixture.pool as unknown as BindingPgPool)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect(thrown).toEqual(new ConsistencyUnavailableError("dependency_unavailable"));
		await admin.query(`ALTER TABLE ${C(n, "hierarchy_link")} ADD COLUMN extra text`);
		await admin.query(`ALTER TABLE ${S(n, "rb_f00_rolebook_member")} ENABLE ROW LEVEL SECURITY`);
		expect((await projected(fixture)).result).toBe("dependency_unavailable");
		// The same view over nothing: the lock sets agree, and the earlier relation's defect wins.
		await admin.query(`DROP VIEW ${S(n, "rb_f01_rolebook_lifecycle")}`);
		await admin.query(`CREATE VIEW ${S(n, "rb_f01_rolebook_lifecycle")} AS SELECT 1 AS a`);
		expect((await projected(fixture)).result).toBe("control_link:-:column_mismatch");
	});

	test("projected: duplicate identities and duplicate or missing lock rows throw beside structural defects", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		await admin.query(`ALTER TABLE ${C(n, "hierarchy_link")} ADD COLUMN extra text`);
		expect((await projected(fixture)).result).toBe("control_link:-:column_mismatch");
		// Ordinal 1 reported under ordinal 0's OID (both resolutions agreeing).
		const duplicate = (sql: string, rows: Answer[]) => {
			if (!IDENTITY(sql)) return rows;
			const first = rows.find((row) => row.ordinal === "0") as Answer;
			return rows.map((row) =>
				row.ordinal === "1" ? { ...row, oid: first.oid, qualified: first.qualified } : row,
			);
		};
		expect((await projected(fixture, duplicate)).result).toBe("dependency_unavailable");
		let calls = 0;
		const lockRows =
			(change: (rows: Answer[]) => Answer[], on: number) => (sql: string, rows: Answer[]) =>
				LOCKS(sql) && ++calls === on ? change(rows) : rows;
		for (const [change, on] of [
			[(rows: Answer[]) => [...rows, rows[0] as Answer], 1],
			[(rows: Answer[]) => rows.slice(1), 1],
			[(rows: Answer[]) => [...rows, { oid: "4294967295" }], 1],
			[(rows: Answer[]) => [...rows, { oid: null }], 1],
		] as const) {
			calls = 0;
			expect((await projected(fixture, lockRows(change, on))).result).toBe(
				"dependency_unavailable",
			);
		}
		// The final lock check, after a structurally clean pass.
		await admin.query(`ALTER TABLE ${C(n, "hierarchy_link")} DROP COLUMN extra`);
		calls = 0;
		expect(
			(
				await projected(
					fixture,
					lockRows((rows) => [...rows, rows[0] as Answer], 2),
				)
			).result,
		).toBe("dependency_unavailable");
		calls = 0;
		expect(
			(
				await projected(
					fixture,
					lockRows((rows) => rows, 2),
				)
			).result,
		).toBe("match");
	});
});

describePg("collations of resource keys", () => {
	test('COLLATE "C" resource keys with default-collation children match', async () => {
		const fixture = await migrated(2, (n, index) => {
			const f = family(n, index);
			return `CREATE TABLE ${q(f.schema)}.${q(f.table)} (tenant_id uuid NOT NULL, id ${f.resourceSqlType}${f.resourceSqlType === "text" ? ' COLLATE "C"' : ""} NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`;
		});
		const n = fixture.names;
		const { rows } = await admin.query(
			`SELECT a.attcollation::regcollation::text AS collation FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attname = 'id'`,
			[R(n, 0)],
		);
		expect(rows[0].collation).toBe('"C"');
		expect(await reason(fixture)).toBe("match");
		// A key index in another collation than its column is no key.
		for (const table of ["owner", "member", "invitation", "idempotency"])
			await admin.query(
				`ALTER TABLE ${S(n, `rb_f00_rolebook_${table}`)} DROP CONSTRAINT rb_f00_rolebook_${table}_resource_fk`,
			);
		await admin.query(`ALTER TABLE ${R(n, 0)} DROP CONSTRAINT f00s_pkey`);
		await admin.query(
			`CREATE UNIQUE INDEX posix_key ON ${R(n, 0)} (tenant_id, id COLLATE "POSIX")`,
		);
		expect(await reason(fixture)).toBe("resource:0:resource_key_mismatch");
		// A nondeterministic resource key column is refused whatever its index.
		await admin.query(`DROP INDEX ${q(n.resource)}.posix_key`);
		await admin.query(
			`CREATE COLLATION ${q(n.resource)}.nd (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
		);
		await admin.query(
			`ALTER TABLE ${R(n, 0)} ALTER COLUMN id TYPE text COLLATE ${q(n.resource)}.nd`,
		);
		await admin.query(`ALTER TABLE ${R(n, 0)} ADD PRIMARY KEY (tenant_id, id)`);
		expect(await reason(fixture)).toBe("resource:0:collation_mismatch");
	});
});

describePg("PostgreSQL 18 column and key forms", () => {
	test("a VIRTUAL generated participating column", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		await admin.query(`ALTER TABLE ${S(n, "rb_f01_rolebook_owner")} DROP COLUMN created_by_id`);
		await admin.query(
			`ALTER TABLE ${S(n, "rb_f01_rolebook_owner")} ADD COLUMN created_by_id text GENERATED ALWAYS AS (subject_id) VIRTUAL`,
		);
		const { rows } = await admin.query(
			`SELECT attgenerated::text AS g FROM pg_attribute WHERE attrelid = $1::regclass AND attname = 'created_by_id'`,
			[S(n, "rb_f01_rolebook_owner")],
		);
		expect(rows[0].g).toBe("v");
		expect(await reason(fixture)).toBe("sharing_owner:1:column_mismatch");
	});

	test("WITHOUT OVERLAPS on a resource is unrelated; conperiod on a used key is refused", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		await admin.query(
			`ALTER TABLE ${R(n, 0)} ADD COLUMN slot int4range, ADD COLUMN valid daterange`,
		);
		await admin.query(
			`ALTER TABLE ${R(n, 0)} ADD CONSTRAINT temporal UNIQUE (slot, valid WITHOUT OVERLAPS)`,
		);
		const { rows } = await admin.query(
			`SELECT conperiod FROM pg_constraint WHERE conname = 'temporal' AND conrelid = $1::regclass`,
			[R(n, 0)],
		);
		expect(rows[0].conperiod).toBe(true);
		expect(await reason(fixture)).toBe("match");
		const fk = await constraintOid("rb_f00_rolebook_owner_resource_fk", n.sharing);
		const pk = await constraintOid("rb_f00_rolebook_owner_pkey", n.sharing);
		const period = (oid: string) => (sql: string, answer: Answer[]) =>
			CONSTRAINTS(sql)
				? answer.map((row) => (row.oid === oid ? { ...row, period: true } : row))
				: answer;
		expect((await projected(fixture, period(fk))).result).toBe(
			"sharing_owner:0:foreign_key_mismatch",
		);
		expect((await projected(fixture, period(pk))).result).toBe(
			"sharing_owner:0:primary_key_mismatch",
		);
	});
});

describePg("RI triggers", () => {
	test("projected: each RI trigger disabled or replica-only, on either side", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		const owner = await constraintOid("rb_f00_rolebook_owner_resource_fk", n.sharing);
		const link = await constraintOid(`${CONTROL_PREFIX}_hierarchy_link_parent_fk`, n.control);
		const cases = [
			[owner, "RI_FKey_check_ins", "sharing_owner:0:foreign_key_mismatch"],
			[owner, "RI_FKey_check_upd", "sharing_owner:0:foreign_key_mismatch"],
			[owner, "RI_FKey_cascade_del", "sharing_owner:0:foreign_key_mismatch"],
			[owner, "RI_FKey_restrict_upd", "sharing_owner:0:foreign_key_mismatch"],
			[link, "RI_FKey_check_ins", "control_link:-:foreign_key_mismatch"],
			[link, "RI_FKey_restrict_del", "control_link:-:foreign_key_mismatch"],
		] as const;
		for (const [constraint, fn, expected] of cases) {
			let found = 0;
			for (const enabled of ["D", "R", "A"]) {
				const { result } = await projected(fixture, (sql, rows) =>
					TRIGGERS(sql)
						? rows.map((row) =>
								row.constraint_oid === constraint && row.function === fn
									? (found++, { ...row, enabled })
									: row,
							)
						: rows,
				);
				expect([fn, enabled, result]).toEqual([fn, enabled, expected]);
			}
			expect(found).toBe(3);
		}
		expect((await projected(fixture)).result).toBe("match");
	});
});

describePg("pooled backends", () => {
	test("SIReadLocks a finished SERIALIZABLE transaction left on the backend are not counted", async () => {
		const fixture = await migrated(1);
		const n = fixture.names;
		const pool = new pg.Pool({
			connectionString: POSTGRES_URL,
			max: 1,
			options: `-c search_path=${q(n.sharing)} -c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
		});
		pool.on("error", () => {});
		pools.push(pool);
		const overlapping = await admin.connect();
		try {
			await overlapping.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			await overlapping.query("SELECT 1");
			const client = await pool.connect();
			const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
			await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			await client.query(`SELECT count(*) FROM ${S(n, "rolebook_sharing_descriptor_binding")}`);
			await client.query("COMMIT");
			client.release();
			const lingering = await admin.query(
				"SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND mode = 'SIReadLock'",
				[pid],
			);
			expect(lingering.rows[0].n).toBeGreaterThan(0);
			const log = record(pool);
			expect(await reason(fixture, inspector(n, 1), pool)).toBe("match");
			// The same backend ran the inspection.
			const again = await pool.connect();
			expect((await again.query("SELECT pg_backend_pid() AS pid")).rows[0].pid).toBe(pid);
			again.release();
			expect(log.length).toBe(0);
		} finally {
			await overlapping.query("ROLLBACK");
			overlapping.release();
		}
	});
});

describePg("composition", () => {
	test("lockPostgres, then verifyPostgres beside an earlier phase's locks", async () => {
		const fixture = await migrated(2);
		const n = fixture.names;
		const plan = planStructureInspection(captureBinding(options(n, 2), context(n)));
		await admin.query(`CREATE TABLE ${q(n.resource)}.earlier (a int)`);
		await admin.query(`CREATE TABLE ${q(n.resource)}.unlocked (a int)`);
		const earlier = await oidOf(`${q(n.resource)}.earlier`);
		const unlocked = await oidOf(`${q(n.resource)}.unlocked`);
		const planned = await oidOf(S(n, "rb_f01_rolebook_audit"));
		const run = async (
			body: (
				query: (sql: string, values: readonly string[]) => Promise<Row[]>,
				log: string[],
			) => Promise<void>,
		) => {
			const client = await fixture.pool.connect();
			const log: string[] = [];
			try {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE");
				await client.query(`LOCK TABLE ONLY ${q(n.resource)}.earlier IN ACCESS SHARE MODE`);
				await body(async (sql, values) => {
					log.push(sql);
					return (await client.query(sql, [...values])).rows as Row[];
				}, log);
			} finally {
				await client.query("ROLLBACK");
				client.release();
			}
		};
		const unavailable = new ConsistencyUnavailableError("dependency_unavailable");
		await run(async (query, log) => {
			expect(await plan.compose.lockPostgres(query)).toStrictEqual({ structureMatches: true });
			const locks = log.filter((sql) => sql.startsWith("LOCK TABLE ONLY"));
			expect(locks).toHaveLength(9 * 2 + 18);
			expect(log.slice(1)).toEqual(locks);
			log.length = 0;
			const result = await plan.compose.verifyPostgres(query, [earlier]);
			expect(log.filter((sql) => sql.startsWith("LOCK"))).toEqual([]);
			expect(log.every((sql) => sql.startsWith("SELECT"))).toBe(true);
			expect(result.structureMatches).toBe(true);
			if (!result.structureMatches) return;
			expect(Object.isFrozen(result)).toBe(true);
			expect(Object.isFrozen(result.verified)).toBe(true);
			expect(result.verified).toHaveLength(9 * 2 + 18);
			for (const entry of result.verified) {
				expect(Object.isFrozen(entry)).toBe(true);
				expect(entry.oid).toBe(await oidOf(entry.sql));
			}
			expect(new Set(result.verified.map((entry) => entry.oid)).size).toBe(9 * 2 + 18);
			expect(result.verified.map((entry) => entry.oid)).not.toContain(earlier);
		});
		// The earlier phase's lock must be declared; an undeclared one is an extra lock.
		await run(async (query) => {
			await plan.compose.lockPostgres(query);
			await expect(plan.compose.verifyPostgres(query, [])).rejects.toEqual(unavailable);
		});
		// A declared relation that is not locked is a missing lock.
		await run(async (query) => {
			await plan.compose.lockPostgres(query);
			await expect(plan.compose.verifyPostgres(query, [earlier, unlocked])).rejects.toEqual(
				unavailable,
			);
		});
		// An earlier phase cannot have verified a planned relation, nor name a malformed OID.
		for (const pre of [
			[earlier, planned],
			[earlier, "0"],
			[earlier, "x"],
		])
			await run(async (query) => {
				await plan.compose.lockPostgres(query);
				await expect(plan.compose.verifyPostgres(query, pre)).rejects.toEqual(unavailable);
			});
		// A refused lock is the lock phase's own answer.
		await admin.query(`DROP TABLE ${S(n, "rb_f01_rolebook_audit")}`);
		await run(async (query) => {
			expect(await plan.compose.lockPostgres(query)).toStrictEqual({
				structureMatches: false,
				relation: "sharing_audit",
				familyIndex: 1,
				reason: "relation_missing",
			});
		});
	});
});
