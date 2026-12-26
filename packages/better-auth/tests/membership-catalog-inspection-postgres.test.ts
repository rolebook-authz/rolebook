import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
/**
 * Combined catalog inspection (internal, increment 1B.2d.3) on real PostgreSQL 18.7. Each world
 * is a fresh scratch database (the inventory accounts for every table-like object in the
 * database) holding the Better Auth source tables and the 1B.2b ledgers in `app`, resources in
 * `res`, real `@rolebook/sharing-postgres` migrations of 1, 2 or 64 families into `rolebook` and
 * the hierarchy control tables in `ctl`. Covered: the narrow empty baseline in both tenancy modes;
 * every phase's refusal and precedence; the origin seeds (missing, foreign cluster, wrong epoch,
 * extra) and the tenant-key codec header (unbound, bound, repair_required, invalid); the tenant
 * type check in both directions; the closed inventory (unknown tables, views, sequences, another
 * schema's family, extension groups, anchor-like names); every probed state role and resources;
 * a wide resource with generated columns (the whole-row type sentinel); the read guard under
 * rewritten evidence; restricted privileges; and the composed seam driven directly in the test's
 * own SERIALIZABLE transaction with prior identities and `timeout_already_set`. Everything runs as
 * the unprivileged test role. Runs only with `ROLEBOOK_POSTGRES_TEST_URL` and a setup role able
 * to create databases.
 */
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import {
	createAccessChangeDeliveryMigrations,
	createProtectedWriteMigrations,
	createPostgresDelegationMigrations,
	createPolicyStoreMigrations,
	applyPostgresMigrations,
	createPgExecutor,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import { createPostgresApprovalStoreMigrations } from "@rolebook/sharing-postgres/guardrails";
import pg from "pg";
import { createPostgresGovernanceMigrations } from "../../sharing-postgres/src/governance-migrations.js";
import { captureBinding } from "../src/membership-binding-config.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import { planCatalogInspection } from "../src/membership-catalog-inspection-checks.js";
import {
	type CatalogInspection,
	createMembershipCatalogInspector,
} from "../src/membership-catalog-inspection.js";
import type { Row } from "../src/membership-evidence.js";
import {
	PG_NON_CATALOG_ACCESS_SHARE_LOCKS,
	PG_OWN_ACCESS_SHARE_LOCKS,
} from "../src/membership-inspection-postgres-identity.js";
import { PgReadGuard } from "../src/membership-inspection-postgres-reads.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import { resolveTables } from "../src/tables.js";
import {
	createScratchCopy,
	dropScratchTemplates,
	requireSetupCapabilities,
	SETUP_CAPS,
	SETUP_URL,
} from "./pg-setup.js";
import { POSTGRES_URL } from "./pg.js";

setDefaultTimeout(300_000);
requireSetupCapabilities("catalog inspection");

const enabled = POSTGRES_URL !== undefined && SETUP_CAPS.createdb;
const id = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);

const TENANT = "00000000-0000-4000-8000-000000000001";
const SINGLE = { mode: "single", tenantId: TENANT };
const MEMBERSHIP = {
	mode: "membership-table",
	membership: { table: "member", tenant: "org_id", subject: "user_id", tenure: "id" },
};
const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

const callbacks: string[] = [];
const type = (index: number) => `f${String(index).padStart(2, "0")}`;
function descriptor(index: number, tenantSqlType: "uuid" | "text" = "uuid", namesake = false) {
	const name = type(index);
	return {
		// Probe fixture family 1 first so its unique index lock is already accepted at the swap.
		resourceType: namesake && index === 1 ? "a01" : name,
		table: namesake && index === 1 ? ["res2", "f00s"] : ["res", `${name}s`],
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: `rb_${name}`,
		tenantSqlType,
		resourceSqlType: "text" as const,
		hierarchyControl: { schema: "ctl", prefix: "ctl" },
		resourceFromRow() {
			callbacks.push(`resourceFromRow:${name}`);
			throw new Error("never called");
		},
	};
}

interface Shape {
	readonly count?: number;
	readonly namesake?: boolean;
	readonly tenancy?: unknown;
	readonly tenantSqlType?: "uuid" | "text";
	readonly reverse?: boolean;
}

function options(shape: Shape = {}) {
	const count = shape.count ?? 1;
	const descriptors = Array.from({ length: count }, (_, index) =>
		descriptor(index, shape.tenantSqlType, shape.namesake),
	);
	const names = descriptors.map((entry) => entry.resourceType);
	return {
		tenancy: shape.tenancy ?? MEMBERSHIP,
		deploymentId: "dep",
		ledger: LEDGER,
		catalog: {
			resourceTypes: shape.reverse ? [...names].reverse() : names,
			descriptors: Object.fromEntries(descriptors.map((entry) => [entry.resourceType, entry])),
			sharingSchema: "rolebook",
		},
	};
}

const context = { tables: resolveTables({ schema: "app" }), dialect: "postgres" as const };
const inspector = (shape: Shape = {}) => createMembershipCatalogInspector(options(shape), context);

interface World {
	readonly pool: pg.Pool;
	readonly url: string;
	readonly name: string;
}

const scratch: { drop(): Promise<void> }[] = [];
const pools: pg.Pool[] = [];
afterEach(async () => {
	const errors: unknown[] = [];
	for (const pool of pools.splice(0)) {
		try {
			await pool.end();
		} catch (error) {
			errors.push(error);
		}
	}
	for (const database of scratch.splice(0)) {
		const deadline = performance.now() + 5_000;
		for (;;) {
			try {
				await database.drop();
				break;
			} catch (error) {
				// The setup role cannot signal a contract backend still exiting after pool.end().
				const code = (error as { code?: unknown } | null)?.code;
				if ((code !== "42501" && code !== "55006") || performance.now() >= deadline) {
					errors.push(error);
					break;
				}
				await Bun.sleep(50);
			}
		}
	}
	if (errors.length > 0) throw errors[0];
});
afterAll(dropScratchTemplates, 60_000);

function poolOn(url: string, path = "pg_catalog"): pg.Pool {
	const pool = new pg.Pool({
		connectionString: url,
		max: 2,
		idleTimeoutMillis: 0,
		options: `-c search_path=${path} -c statement_timeout=60000`,
	});
	pool.on("error", () => {});
	pools.push(pool);
	return pool;
}

interface Build {
	readonly count?: number;
	readonly namesake?: boolean;
	readonly tenancy?: unknown;
	readonly member?: string;
	readonly tenantSqlType?: "uuid" | "text";
	readonly resource?: (index: number) => string;
}

/** A fresh database: sources, ledgers, resources and real migrations of `count` families. */
async function world(build: Build = {}): Promise<World> {
	const name = `rbcat_${id()}`;
	const count = build.count ?? 1;
	const tables = Array.from({ length: count }, (_, index) => build.resource?.(index));
	const database = await createScratchCopy(name, JSON.stringify({ ...build, tables }), (url) =>
		populate(url, build),
	);
	scratch.push(database);
	return { pool: poolOn(database.url, "rolebook"), url: database.url, name };
}

async function populate(url: string, build: Build): Promise<void> {
	const pool = poolOn(url);
	const migration = poolOn(url, "rolebook,pg_catalog");
	try {
		const tenant = build.tenantSqlType ?? "uuid";
		await pool.query(
			"CREATE SCHEMA app; CREATE SCHEMA res; CREATE SCHEMA rolebook; CREATE SCHEMA ctl",
		);
		await pool.query(`CREATE TABLE app."user" (id text PRIMARY KEY, name text)`);
		if ((build.tenancy ?? MEMBERSHIP) === MEMBERSHIP)
			await pool.query(
				build.member ??
					`CREATE TABLE app.member (id text PRIMARY KEY, org_id ${tenant} NOT NULL, user_id text NOT NULL, UNIQUE (org_id, user_id))`,
			);
		expect(
			await createMembershipLedgerMigrator({
				dialect: "postgres",
				ledger: { schema: "app", ...LEDGER },
			}).apply(pool as unknown as BindingPgPool),
		).toEqual({ status: "created" });
		const count = build.count ?? 1;
		for (let index = 0; index < count; index++)
			await pool.query(
				build.resource?.(index) ??
					`CREATE TABLE res.${type(index)}s (tenant_id ${tenant} NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
			);
		const executor = createPgExecutor(migration);
		for (let index = 0; index < count; index++)
			await applyPostgresMigrations(
				executor,
				createResourceSharingMigrations(descriptor(index, tenant, build.namesake) as never),
				{ attempts: 1 },
			);
	} finally {
		for (const used of [pool, migration]) pools.splice(pools.indexOf(used), 1);
		try {
			await pool.end();
		} finally {
			await migration.end();
		}
	}
}

const PHASES = ["schema", "structure", "registration", "seed", "inventory", "state"];

function assertExact(result: CatalogInspection): void {
	expect(Object.isFrozen(result)).toBe(true);
	expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
	expect(Object.getOwnPropertySymbols(result)).toEqual([]);
	if (result.catalogMatches) {
		expect(result).toStrictEqual({ catalogMatches: true, resourceRows: false });
		return;
	}
	expect(PHASES).toContain(result.phase);
	const keys = ["catalogMatches", "familyIndex", "phase", "reason", "relation"];
	if (result.phase === "state") keys.push("resourceRows");
	expect(Reflect.ownKeys(result).sort()).toEqual(keys.sort());
}

/** Locks other client backends hold on the world's relations: none after an inspection. */
async function heldLocks(w: World): Promise<number> {
	const { rows } = await w.pool.query(
		`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid AND s.backend_type = 'client backend' WHERE l.locktype = 'relation' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND l.pid <> pg_backend_pid()`,
	);
	return rows[0].n;
}

async function label(w: World, inspection = inspector()): Promise<string> {
	const result = await inspection.inspect(w.pool as unknown as BindingPgPool);
	assertExact(result);
	expect(await heldLocks(w)).toBe(0);
	if (result.catalogMatches) return "match";
	const base = `${result.phase}:${result.relation ?? "-"}:${result.familyIndex ?? "-"}:${result.reason}`;
	return result.phase === "state" ? `${base}:${result.resourceRows}` : base;
}

/** Run `sql` with every user trigger of `table` disabled (re-enabled before the inspection). */
async function quietly(w: World, table: string, sql: string): Promise<void> {
	await w.pool.query(
		`BEGIN; ALTER TABLE ${table} DISABLE TRIGGER USER; ${sql}; ALTER TABLE ${table} ENABLE TRIGGER USER; COMMIT`,
	);
}

const describePg = enabled ? describe : describe.skip;

describePg("the empty baseline", () => {
	test("both modes, 1 and 2 families, reversed: an exact match", async () => {
		for (const tenancy of [MEMBERSHIP, SINGLE])
			for (const count of [1, 2]) {
				const w = await world({ count, tenancy });
				expect(await label(w, inspector({ count, tenancy }))).toBe("match");
				expect(await label(w, inspector({ count, tenancy, reverse: true }))).toBe("match");
			}
		const text = await world({ tenantSqlType: "text" });
		expect(await label(text, inspector({ tenantSqlType: "text" }))).toBe("match");
		expect(callbacks).toEqual([]);
	});

	test("64 families", async () => {
		const w = await world({ count: 64, tenancy: SINGLE });
		const started = performance.now();
		expect(await label(w, inspector({ count: 64, tenancy: SINGLE }))).toBe("match");
		expect(performance.now() - started).toBeLessThan(60_000);
	});

	test("a wide resource with generated columns: the whole-row sentinel still holds", async () => {
		const extra = Array.from({ length: 200 }, (_, index) => `c${index} text`).join(", ");
		const w = await world({
			resource: (index) =>
				`CREATE TABLE res.${type(index)}s (tenant_id uuid NOT NULL, id text NOT NULL, version text NOT NULL, r text, ${extra}, doubled text GENERATED ALWAYS AS (c0 || c0) STORED, virt text GENERATED ALWAYS AS (c1 || 'x') VIRTUAL, PRIMARY KEY (tenant_id, id))`,
		});
		expect(await label(w)).toBe("match");
		await w.pool.query(
			`INSERT INTO res.f00s (tenant_id, id, version, c0) VALUES ('${TENANT}', 'r1', '1', repeat('x', 100000))`,
		);
		expect(await label(w)).toBe("state:resource:0:resource_rows_present:true");
	});

	test("source rows do not prevent an empty answer", async () => {
		const w = await world();
		await w.pool.query(`INSERT INTO app."user" (id) VALUES ('u1')`);
		await w.pool.query(`INSERT INTO app.member VALUES ('m1', '${TENANT}', 'u1')`);
		expect(await label(w)).toBe("match");
	});
});

describePg("state and resource rows", () => {
	test("each ledger and control alone, including children whose parents would mask them", async () => {
		const deployment = "INSERT INTO app.rb_deployment VALUES ('dep','x','{}','{}')";
		const barrier = "INSERT INTO ctl.ctl_tenant_writer_barrier(tenant_id) VALUES ('t')";
		const admission = `${barrier}; INSERT INTO ctl.ctl_hierarchy_admission
 (tenant_id,state,lifecycle_generation,authority_epoch,protocol_floor,configuration_generation,policy_generation,tenant_roles_revision,enrolled_types,bootstrap_type,bootstrap_id,bootstrap_incarnation)
 VALUES ('t','building',1,'a',1,'c',0,0,'[]','f','r','i')`;
		const hierarchy = `${admission}; INSERT INTO ctl.ctl_hierarchy_tenant VALUES ('t',0)`;
		const digest = "'sha256:'||repeat('a',64)";
		const graph = `INSERT INTO ctl.ctl_group_graph SELECT 't',profile_id,'team','active',1,1,0,${digest},'f','r','i','p','c','n',${digest},'ids_never_reused' FROM ctl.ctl_tenant_key_codec`;
		const nodes = `${graph}; INSERT INTO ctl.ctl_group_node VALUES ('t','team','a',0,1,NULL),('t','team','b',0,1,NULL)`;
		const cases = [
			["ledger_deployment", "app.rb_deployment", deployment],
			[
				"ledger_families",
				"app.rb_family",
				`${deployment}; INSERT INTO app.rb_family VALUES ('dep','f','{}','x')`,
			],
			[
				"ledger_bindings",
				"app.rb_binding",
				`${deployment}; INSERT INTO app.rb_binding VALUES ('dep','t','user','u','single',1,'s',NULL,NULL)`,
			],
			["control_barrier", "ctl.ctl_tenant_writer_barrier", barrier],
			["control_admission", "ctl.ctl_hierarchy_admission", admission],
			["control_hierarchyTenant", "ctl.ctl_hierarchy_tenant", hierarchy],
			[
				"control_link",
				"ctl.ctl_hierarchy_link",
				`${hierarchy}; INSERT INTO ctl.ctl_hierarchy_link VALUES ('t','f','r',NULL,NULL,0,1)`,
			],
			[
				"control_authoritySemantics",
				"ctl.ctl_hierarchy_authority_semantics_v1",
				"INSERT INTO ctl.ctl_hierarchy_authority_semantics_v1 VALUES ('t',1,'d','{}','e','b','s','{}',now())",
			],
			[
				"control_inventory",
				"ctl.ctl_hierarchy_inventory",
				`${admission}; INSERT INTO ctl.ctl_hierarchy_inventory VALUES ('t',1,0,0,'c','s',0,NULL,NULL,NULL,0,false)`,
			],
			[
				"control_principalGeneration",
				"ctl.ctl_principal_generation",
				"INSERT INTO ctl.ctl_principal_generation VALUES ('t','user','u',0)",
			],
			[
				"control_policyIssuer",
				"ctl.ctl_policy_issuer",
				"INSERT INTO ctl.ctl_policy_issuer VALUES ('p','s')",
			],
			[
				"control_controlReceipt",
				"ctl.ctl_control_receipt",
				`${admission}; INSERT INTO ctl.ctl_control_receipt VALUES ('t','k','enroll',${digest},${digest},'e',1,'enrolled',${digest},now())`,
			],
			[
				"control_verifierProgress",
				"ctl.ctl_hierarchy_verifier_progress",
				`${admission}; INSERT INTO ctl.ctl_hierarchy_verifier_progress VALUES ('t','e',1,1,NULL,NULL,false,1,false)`,
			],
			["control_groupGraph", "ctl.ctl_group_graph", graph],
			["control_groupNode", "ctl.ctl_group_node", nodes],
			[
				"control_groupEdge",
				"ctl.ctl_group_edge",
				`${nodes}; INSERT INTO ctl.ctl_group_edge VALUES ('t','team','a','team','b',0)`,
			],
			[
				"control_groupRepair",
				"ctl.ctl_group_repair",
				`${graph}; INSERT INTO ctl.ctl_group_repair VALUES ('t',1,0,'reset_nodes',0,NULL,NULL)`,
			],
		] as const;
		const plan = planCatalogInspection(captureBinding(options(), context));
		for (const [role, table, insert] of cases) {
			const w = await world();
			if (insert.includes("INSERT INTO ctl.ctl_hierarchy_admission"))
				await quietly(w, "ctl.ctl_hierarchy_admission", insert);
			else await w.pool.query(insert);
			const client = await w.pool.connect();
			try {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				const query = on(client);
				await plan.compose.lockPostgres(query);
				// FK parents must exist in a valid fixture. For their presence probes only, ask PostgreSQL
				// for the empty sentinel, isolating the child's real row without disabling constraints.
				const result = await plan.compose.verifyPostgres(async (sql, values) => {
					const name = /FROM ONLY "([^"]+)"\."([^"]+)" AS r RIGHT JOIN/.exec(sql);
					if (
						name &&
						sql.startsWith("SELECT r.tableoid") &&
						`${name[1]}.${name[2]}` !== table &&
						insert.includes(`INSERT INTO ${name[1]}.${name[2]}`)
					)
						return query(sql.replace("one(k) ON true", "one(k) ON false"), values);
					return query(sql, values);
				}, []);
				const firstState = { relation: role, familyIndex: null };
				expect(result).toMatchObject({
					observed: true,
					firstState,
					firstNonLedgerState: role.startsWith("ledger_") ? null : firstState,
					resourceRows: false,
					deploymentPresent: role === "ledger_deployment",
					familiesPresent: role === "ledger_families",
					bindingsPresent: role === "ledger_bindings",
				});
			} finally {
				await rollbackAndRelease(client);
			}
		}
	});

	test("each family role independently in both sorted families", async () => {
		const shape = { count: 2, reverse: true };
		for (const index of [0, 1]) {
			const resource = `INSERT INTO res.${type(index)}s VALUES ('${TENANT}','r','1')`;
			const prefix = `rolebook.rb_${type(index)}_rolebook_`;
			const cases = [
				["owner", "owner", true, `VALUES ('${TENANT}','r','user','u',now(),'user','u')`],
				["member", "member", true, `VALUES ('${TENANT}','r','user','u','viewer',now(),'user','u')`],
				[
					"invitation",
					"invitation",
					true,
					`VALUES ('${TENANT}','r','i','user','u',NULL,'viewer','d',now(),now(),'user','u')`,
				],
				[
					"audit",
					"audit",
					false,
					`(event_id,tenant_id,resource_id,actor_type,actor_id,action,occurred_at,idempotency_key) VALUES ('e','${TENANT}','r','a','b','c',now(),'k')`,
				],
				["idempotency", "idempotency", true, `VALUES ('${TENANT}','r','k','f',0)`],
				["lifecycle", "lifecycle", false, `VALUES ('${TENANT}','r','o','k','f',NULL,now())`],
				["revision_floor", "revisionFloor", false, `VALUES ('${TENANT}','r',0)`],
				[
					"import_receipt",
					"importReceipt",
					false,
					`VALUES ('${TENANT}','a','b','c','d',0,'e','f','g','h')`,
				],
			] as const;
			for (const [suffix, role, parent, values] of cases) {
				const w = await world(shape);
				if (parent) await w.pool.query(resource);
				await w.pool.query(`INSERT INTO ${prefix}${suffix} ${values}`);
				expect(await label(w, inspector(shape))).toBe(
					`state:sharing_${role}:${index}:state_nonempty:${parent}`,
				);
			}
		}
	});

	test("a changed control descriptor is a registration refusal", async () => {
		const w = await world();
		await quietly(
			w,
			"ctl.ctl_descriptor_profile",
			"UPDATE ctl.ctl_descriptor_profile SET profile_id='other'",
		);
		expect(await label(w)).toBe("registration:control_descriptorProfile:-:registration_mismatch");
	});

	test("resource rows alone, first populated family; an owner with its resource", async () => {
		const w = await world({ count: 2 });
		const shape = { count: 2 };
		await w.pool.query(`INSERT INTO res.f01s VALUES ('${TENANT}', 'r', '1')`);
		expect(await label(w, inspector(shape))).toBe("state:resource:1:resource_rows_present:true");
		await w.pool.query(
			`INSERT INTO rolebook.rb_f01_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES ('${TENANT}', 'r', 'user', 'u', now(), 'user', 'u')`,
		);
		expect(await label(w, inspector(shape))).toBe("state:sharing_owner:1:state_nonempty:true");
	});

	test("the tenant-key codec header: bound, repair_required, invalid", async () => {
		const w = await world();
		const codec = "ctl.ctl_tenant_key_codec";
		await quietly(w, codec, `UPDATE ${codec} SET state = 'bound', codec = 'uuid'`);
		expect(await label(w)).toBe("state:control_tenantKeyCodec:-:state_nonempty:false");
		await quietly(w, codec, `UPDATE ${codec} SET state = 'bound', codec = 'text'`);
		expect(await label(w)).toBe("seed:control_tenantKeyCodec:-:seed_mismatch");
		await quietly(w, codec, `UPDATE ${codec} SET state = 'repair_required', codec = NULL`);
		expect(await label(w)).toBe("state:control_tenantKeyCodec:-:state_nonempty:false");
		await quietly(w, codec, `DELETE FROM ${codec}`);
		expect(await label(w)).toBe("seed:control_tenantKeyCodec:-:seed_incomplete");
	});
});

describePg("seeds", () => {
	test("origins: foreign cluster, wrong epoch, missing, extra", async () => {
		const w = await world({ count: 2 });
		const shape = { count: 2 };
		const { rows } = await w.pool.query(
			"SELECT pg_catalog.has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE') AS ok",
		);
		const origin = "rolebook.rolebook_access_delivery_origin";
		const allowed = rows[0].ok === true;
		if (!allowed) {
			// A cluster that revoked EXECUTE: the migration skipped its origins, and a complete set
			// cannot be checked against the cluster without the function.
			expect(await label(w, inspector(shape))).toBe(
				"seed:access_delivery_origin:-:seed_incomplete",
			);
			await w.pool.query(
				`INSERT INTO ${origin} (audit_table, cluster_id) VALUES ('rb_f00_rolebook_audit', '1'), ('rb_f01_rolebook_audit', '1')`,
			);
			expect(await label(w, inspector(shape))).toBe(
				"seed:access_delivery_origin:-:privilege_missing",
			);
			return;
		}
		expect(await label(w, inspector(shape))).toBe("match");
		await w.pool.query(`UPDATE ${origin} SET cluster_id = '1' WHERE audit_table LIKE 'rb_f01%'`);
		expect(await label(w, inspector(shape))).toBe("seed:access_delivery_origin:-:seed_mismatch");
		await w.pool.query(
			`UPDATE ${origin} SET cluster_id = (SELECT system_identifier::text FROM pg_control_system()), epoch = 2`,
		);
		expect(await label(w, inspector(shape))).toBe("seed:access_delivery_origin:-:seed_mismatch");
		await w.pool.query(`UPDATE ${origin} SET epoch = 1`);
		expect(await label(w, inspector(shape))).toBe("match");
		await w.pool.query(`DELETE FROM ${origin} WHERE audit_table LIKE 'rb_f00%'`);
		expect(await label(w, inspector(shape))).toBe("seed:access_delivery_origin:-:seed_incomplete");
		for (const cluster of [
			"-0",
			"01",
			"-01",
			"+1",
			"9223372036854775808",
			"-9223372036854775809",
			"9999999999999999999",
			"0",
			"9223372036854775807",
			"-9223372036854775808",
		]) {
			await w.pool.query(`UPDATE ${origin} SET cluster_id=$1`, [cluster]);
			const valid = ["0", "9223372036854775807", "-9223372036854775808"].includes(cluster);
			expect([cluster, await label(w, inspector(shape))]).toEqual([
				cluster,
				`seed:access_delivery_origin:-:${valid ? "seed_incomplete" : "seed_mismatch"}`,
			]);
		}
		await w.pool.query(
			`INSERT INTO ${origin} (audit_table, cluster_id) VALUES ('rb_f00_rolebook_audit', '1'), ('other_audit', '1')`,
		);
		expect(await label(w, inspector(shape))).toBe("seed:access_delivery_origin:-:seed_mismatch");
	});
});

describePg("phase refusals and precedence", () => {
	test("tenant type in both directions, after the schema", async () => {
		// Planned uuid, a text membership tenant; planned text, a uuid membership tenant.
		const text = await world({
			member: `CREATE TABLE app.member (id text PRIMARY KEY, org_id text NOT NULL, user_id text NOT NULL, UNIQUE (org_id, user_id))`,
		});
		expect(await label(text)).toBe("schema:source_membership:-:tenant_type_mismatch");
		const uuid = await world({
			tenantSqlType: "text",
			member: `CREATE TABLE app.member (id text PRIMARY KEY, org_id uuid NOT NULL, user_id text NOT NULL, UNIQUE (org_id, user_id))`,
		});
		expect(await label(uuid, inspector({ tenantSqlType: "text" }))).toBe(
			"schema:source_membership:-:tenant_type_mismatch",
		);
		// A structure refusal (a resource tenant of the wrong type) precedes it.
		const resource = await world({ tenantSqlType: "text" });
		expect(await label(resource)).toBe("structure:resource:0:column_mismatch");
		const varchar = await world({
			tenantSqlType: "text",
			member: `CREATE TABLE app.member (id text PRIMARY KEY, org_id varchar(64) NOT NULL, user_id text NOT NULL, UNIQUE (org_id, user_id))`,
		});
		expect(await label(varchar, inspector({ tenantSqlType: "text" }))).toBe("match");
	});

	test("schema, structure and registration refusals", async () => {
		const w = await world({ count: 2 });
		const shape = { count: 2 };
		await w.pool.query(`ALTER TABLE app.rb_binding ADD COLUMN "Sensitive" text`);
		expect(await label(w, inspector(shape))).toBe("schema:ledger_bindings:-:column_unexpected");
		await w.pool.query(`ALTER TABLE app.rb_binding DROP COLUMN "Sensitive"`);
		await w.pool.query("DROP TABLE rolebook.rb_f01_rolebook_import_receipt");
		expect(await label(w, inspector(shape))).toBe(
			"structure:sharing_importReceipt:1:relation_missing",
		);
		// A second registered family the plan does not name.
		const extra = await world({ count: 2 });
		expect(await label(extra, inspector({ count: 1 }))).toBe(
			"registration:sharing_descriptor_binding:-:registration_mismatch",
		);
		await quietly(
			extra,
			"rolebook.rolebook_sharing_descriptor_binding",
			"UPDATE rolebook.rolebook_sharing_descriptor_binding SET descriptor_binding = descriptor_binding || ' '",
		);
		expect(await label(extra, inspector({ count: 2 }))).toBe(
			"registration:sharing_descriptor_binding:-:registration_mismatch",
		);
	});

	test("privileges: a revoked registry and a revoked state table", async () => {
		const w = await world();
		await w.pool.query("REVOKE SELECT ON ctl.ctl_principal_generation FROM CURRENT_USER");
		const result = await label(w);
		expect(result.endsWith(":privilege_missing")).toBe(true);
		const control = await world();
		await control.pool.query(
			"REVOKE SELECT ON rolebook.rolebook_access_delivery_origin FROM CURRENT_USER",
		);
		expect((await label(control)).endsWith(":privilege_missing")).toBe(true);
	});

	test("all six real extension migrations require complete corroboration", async () => {
		const config = { tablePrefix: "ext", schema: "rolebook" };
		const migrations = [
			[createAccessChangeDeliveryMigrations(config), "access_cursor_v1", "audit_table"],
			[createProtectedWriteMigrations(config), "outbox_v1", "receipt_id"],
			[createPostgresGovernanceMigrations(config), "governance_request", "governance_rule_id"],
			[createPostgresDelegationMigrations(config), "delegation_grant_v1", "root_id"],
			[createPolicyStoreMigrations(config), "policy_version", "document"],
			[createPostgresApprovalStoreMigrations(config), "approval_request", "subject_type"],
		] as const;
		for (const [steps, table, column] of migrations) {
			const w = await world();
			for (const step of steps) await w.pool.query(typeof step === "string" ? step : step.sql);
			const result = await inspector().inspect(w.pool as unknown as BindingPgPool);
			expect([table, result]).toStrictEqual([
				table,
				{
					catalogMatches: false,
					phase: "inventory",
					relation: null,
					familyIndex: null,
					reason: "unsupported_extension",
				},
			]);
			// The rest of a group stays a partial group; a lone table without its characteristic
			// column is an ordinary application table.
			const drift = `ALTER TABLE ext_${table} RENAME COLUMN ${column} TO unrelated`;
			await w.pool.query(drift);
			expect([table, await label(w)]).toEqual([
				table,
				table === "approval_request" ? "match" : "inventory:-:-:boundary_unproven",
			]);
		}
	});

	test("tables in system namespaces stay in the census and both lock lists; public ones pass", async () => {
		const w = await world();
		const url = new URL(SETUP_URL as string);
		url.pathname = `/${w.name}`;
		const setup = poolOn(url.toString());
		// The optional fixture grants CREATE on the two namespaces to the setup role in template1.
		const { rows } = await setup.query(
			"SELECT has_schema_privilege('pg_catalog','CREATE') AND has_schema_privilege('information_schema','CREATE') AS allowed",
		);
		if (!rows[0].allowed) {
			// Standard restricted setups cannot relocate into pg_catalog. An ordinary table passes.
			await w.pool.query("CREATE TABLE public.rogue(id text)");
			expect(await label(w)).toBe("match");
			return;
		}
		await setup.query(
			"CREATE TABLE public.rogue(id text); ALTER TABLE public.rogue SET SCHEMA pg_catalog",
		);
		expect(await label(w)).toBe("inventory:-:-:boundary_unproven");
		const client = await setup.connect();
		try {
			await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			await client.query("LOCK TABLE ONLY pg_catalog.rogue IN ACCESS SHARE MODE");
			const query = on(client);
			const locks = await query(PG_NON_CATALOG_ACCESS_SHARE_LOCKS, []);
			expect(locks).toEqual(
				(await client.query("SELECT 'pg_catalog.rogue'::regclass::oid::text AS oid")).rows,
			);
			const guard = await PgReadGuard.create(query, []);
			await expect(guard.expectExact(query)).rejects.toThrow(ConsistencyUnavailableError);
		} finally {
			await rollbackAndRelease(client);
		}
		await setup.query(
			"DROP TABLE pg_catalog.rogue; CREATE TABLE information_schema.rogue(id text)",
		);
		expect(await label(w)).toBe("inventory:-:-:boundary_unproven");
	});

	test("inventory: unknown tables, views, sequences, anchor-like names and extensions", async () => {
		const cases: [string, string][] = [
			// Ordinary application objects pass.
			["CREATE TABLE public.session (id text)", "match"],
			["CREATE VIEW public.v AS SELECT 1 AS one", "match"],
			["CREATE SEQUENCE public.s", "match"],
			["CREATE SCHEMA rolebook_membership", "match"],
			// Reserved names of any kind, anywhere, and planned bare names in another schema do not.
			[
				"CREATE VIEW public.notes_rolebook_owner AS SELECT 1 AS one",
				"inventory:-:-:boundary_unproven",
			],
			["CREATE SEQUENCE public.rblm_s", "inventory:-:-:boundary_unproven"],
			[
				"CREATE TABLE public.rolebook_access_delivery_origin (id text)",
				"inventory:-:-:boundary_unproven",
			],
			["CREATE TABLE public.ctl_notes (id text)", "inventory:-:-:boundary_unproven"],
			["CREATE TABLE public.rb_f00_rolebook_notes (id text)", "inventory:-:-:boundary_unproven"],
			// Application data (the source user included) may share a bare name across schemas.
			[`CREATE TABLE public."user" (id text)`, "match"],
			["CREATE TABLE public.f00s (id text)", "match"],
			[
				"CREATE SCHEMA rolebook_reconciliation; CREATE VIEW rolebook_reconciliation.anything AS SELECT 1 AS one",
				"inventory:-:-:boundary_unproven",
			],
			// A partial control profile on its characteristic columns.
			[
				"CREATE TABLE public.other_tenant_writer_barrier (tenant_id text, revision bigint, enrollment_lifecycle text)",
				"inventory:-:-:boundary_unproven",
			],
			["CREATE TABLE public.other_tenant_writer_barrier (tenant_id text)", "match"],
			[
				"CREATE SCHEMA rolebook_membership; CREATE TABLE rolebook_membership.rblm_deployment_anchor (id text)",
				"inventory:-:-:boundary_unproven",
			],
			["CREATE TABLE app.rblm_deployment_anchor (id text)", "inventory:-:-:boundary_unproven"],
			[
				"CREATE TABLE ctl.rolebook_hierarchy_admission (tenant_id text)",
				"inventory:-:-:extra_control",
			],
			[
				"CREATE TABLE public.app_approval_request (seq bigserial PRIMARY KEY, id text, tenant text, request_key text, status text, policy_id text, subject_type text, subject_id text, expires_at_ms bigint, grant_expires_at_ms bigint, document text); CREATE INDEX app_approval_request_tenant_idx ON public.app_approval_request (seq, tenant); CREATE INDEX app_approval_request_key_idx ON public.app_approval_request (request_key)",
				"inventory:-:-:boundary_unproven",
			],
			[
				"CREATE TABLE public.app_approval_request (seq bigserial PRIMARY KEY, id text, tenant text, request_key text, status text, policy_id text, subject_type text, subject_id text, expires_at_ms bigint, grant_expires_at_ms bigint, document text)",
				"inventory:-:-:boundary_unproven",
			],
		];
		for (const [ddl, expected] of cases) {
			const w = await world();
			await w.pool.query(ddl);
			expect([ddl, await label(w)]).toEqual([ddl, expected]);
		}
	});

	test("budget: unrelated tables beyond it are filtered in SQL; candidates beyond theirs refuse", async () => {
		const w = await world();
		for (let start = 0; start <= 4096; start += 512) {
			const end = Math.min(start + 511, 4096);
			await w.pool.query(
				`DO $$ BEGIN FOR i IN ${start}..${end} LOOP EXECUTE pg_catalog.format('CREATE TABLE public.app_%s (id text)', i); END LOOP; END $$`,
			);
		}
		expect(await label(w)).toBe("match");
		await w.pool.query(
			"DO $$ BEGIN FOR i IN 0..128 LOOP EXECUTE pg_catalog.format('CREATE TABLE public.p%s_tenant_role_revision (id text)', i); END LOOP; END $$",
		);
		expect(await label(w)).toBe("inventory:-:-:boundary_unproven");
	});

	test("TEMP objects: another session's are invisible, the inspecting session's own count", async () => {
		const w = await world();
		const other = new pg.Client({ connectionString: w.url });
		await other.connect();
		try {
			await other.query("CREATE TEMP TABLE scratch (id text)");
			expect(await label(w)).toBe("match");
		} finally {
			await other.end();
		}
		const single = new pg.Pool({
			connectionString: w.url,
			max: 1,
			options: "-c search_path=rolebook",
		});
		pools.push(single);
		await single.query("CREATE TEMP TABLE mine (id text)");
		const result = await inspector().inspect(single as unknown as BindingPgPool);
		expect(result).toStrictEqual({
			catalogMatches: false,
			phase: "inventory",
			relation: null,
			familyIndex: null,
			reason: "boundary_unproven",
		});
	});

	test("inventory: an unregistered family in another schema", async () => {
		const w = await world();
		const other = poolOn(w.url, "other,pg_catalog");
		await w.pool.query(
			`CREATE SCHEMA other; CREATE TABLE res.g00s (tenant_id uuid NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
		);
		await applyPostgresMigrations(
			createPgExecutor(other),
			createResourceSharingMigrations({
				...descriptor(0),
				resourceType: "g00",
				table: ["res", "g00s"],
				sharingTablePrefix: "rb_g00",
				hierarchyControl: undefined,
			} as never),
			{ attempts: 1 },
		);
		expect(await label(w)).toBe("inventory:-:-:extra_family");
	});

	test("state comes last: a reserved table wins over a populated resource", async () => {
		const w = await world();
		await w.pool.query(
			`INSERT INTO res.f00s VALUES ('${TENANT}', 'r', '1'); CREATE TABLE public.notes (id text)`,
		);
		expect(await label(w)).toBe("state:resource:0:resource_rows_present:true");
		await w.pool.query("CREATE TABLE public.notes_rolebook_audit (id text)");
		expect(await label(w)).toBe("inventory:-:-:boundary_unproven");
	});
});

async function rollbackAndRelease(client: pg.PoolClient) {
	let discard = false;
	try {
		await client.query("ROLLBACK");
	} catch {
		discard = true;
	} finally {
		client.release(discard);
	}
}

/** A statement function over one checked-out client in the test's own transaction. */
function on(client: pg.PoolClient, rewrite?: (sql: string, rows: Row[]) => Row[]) {
	return async (sql: string, values: readonly string[]): Promise<readonly Row[]> => {
		const { rows } = await client.query({ text: sql, values: [...values] });
		return rewrite === undefined ? rows : rewrite(sql, rows);
	};
}

/** Pause just before a chosen statement, leaving the other pool connection free to commit. */
async function during(
	w: World,
	marker: string,
	change: (client: pg.PoolClient) => Promise<void>,
	shape: Shape = {},
	afterRead?: (client: pg.PoolClient, rows: readonly Row[]) => Promise<void>,
	subsequentSql?: string[],
) {
	const client = await w.pool.connect();
	let hit = false;
	try {
		await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
		const query = on(client);
		const answer = await planCatalogInspection(captureBinding(options(shape), context)).postgres(
			async (sql, values) => {
				if (hit) subsequentSql?.push(sql);
				if (!hit && sql.includes(marker)) {
					hit = true;
					await change(client);
					const rows = await query(sql, values);
					await afterRead?.(client, rows);
					return rows;
				}
				return query(sql, values);
			},
		);
		return answer;
	} finally {
		await rollbackAndRelease(client);
		expect(hit).toBe(true);
	}
}

const resourceRead = 'FROM ONLY "res"."f00s" AS r RIGHT JOIN';
describePg("coordinated catalog changes", () => {
	test("a committed resource and history row enter the next snapshot together", async () => {
		const w = await world();
		expect(
			await during(w, resourceRead, async () => {
				await w.pool.query(
					`BEGIN; INSERT INTO res.f00s VALUES ('${TENANT}','r','1'); INSERT INTO rolebook.rb_f00_rolebook_revision_floor VALUES ('${TENANT}','r',0); COMMIT`,
				);
			}),
		).toStrictEqual({ catalogMatches: true, resourceRows: false });
		expect(await label(w)).toBe("state:sharing_revisionFloor:0:state_nonempty:true");
	});

	test("an empty namesake already locked before the snapshot changes only the row type", async () => {
		const shape = { count: 2, namesake: true };
		const w = await world({
			...shape,
			resource: (index) =>
				index === 0
					? "CREATE TABLE res.f00s (tenant_id uuid NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))"
					: "CREATE SCHEMA res2; CREATE TABLE res2.f00s (LIKE res.f00s INCLUDING ALL)",
		});
		const locks = async (client: pg.PoolClient) =>
			new Set((await client.query(PG_NON_CATALOG_ACCESS_SHARE_LOCKS)).rows.map((row) => row.oid));
		let before = new Set<string>();
		let original: string;
		let replacement: string;
		const subsequentSql: string[] = [];
		let observed = false;
		const run = during(
			w,
			resourceRead,
			async (client) => {
				before = await locks(client);
				const { rows } = await client.query(
					"SELECT oid::text, reltype::text FROM pg_class WHERE oid IN ('res.f00s'::regclass, 'res2.f00s'::regclass) ORDER BY relnamespace = 'res'::regnamespace DESC",
				);
				expect(rows).toHaveLength(2);
				for (const row of rows) expect(before.has(row.oid)).toBe(true);
				original = rows[0].reltype;
				replacement = rows[1].reltype;
				await w.pool.query(
					"BEGIN; SET LOCAL lock_timeout='2s'; ALTER SCHEMA res RENAME TO displaced; ALTER SCHEMA res2 RENAME TO res; COMMIT",
				);
			},
			shape,
			async (client, rows) => {
				expect(await locks(client)).toEqual(before);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({ rb_empty: true, rb_tableoid: null, rb_type: replacement });
				expect(rows[0]?.rb_type).not.toBe(original);
				observed = true;
			},
			subsequentSql,
		);
		await expect(run).rejects.toThrow(ConsistencyUnavailableError);
		await expect(run).rejects.toMatchObject({ reason: "dependency_unavailable" });
		expect(observed).toBe(true);
		// Only acceptDelta runs before the empty row's type contradicts the snapshot.
		expect(subsequentSql).toHaveLength(1);
		expect(subsequentSql[0]).toContain(
			` AS own\nFROM pg_catalog.pg_locks l\nWHERE ${PG_OWN_ACCESS_SHARE_LOCKS}`,
		);
	});

	test("a same-name schema swap or a lock invisible to the snapshot contradicts verification", async () => {
		for (const swap of [true, false]) {
			const w = await world();
			await expect(
				during(w, resourceRead, async (client) => {
					if (swap) {
						await w.pool.query(
							"BEGIN; SET LOCAL lock_timeout='2s'; ALTER SCHEMA res RENAME TO displaced; CREATE SCHEMA res; CREATE TABLE res.f00s (id text); COMMIT",
						);
					} else {
						await w.pool.query("CREATE TABLE app.late(id text)");
						await client.query("LOCK TABLE ONLY app.late IN ACCESS SHARE MODE");
						expect(
							(await client.query("SELECT oid FROM pg_class WHERE relname='late'")).rows,
						).toEqual([]);
					}
				}),
			).rejects.toThrow(ConsistencyUnavailableError);
		}
	});

	test("column-level access to mapped fields omits a column needed by the whole-row read", async () => {
		const w = await world();
		await w.pool.query(
			"ALTER TABLE res.f00s ADD COLUMN private_note text; REVOKE SELECT ON res.f00s FROM CURRENT_USER; GRANT SELECT(tenant_id,id,version,rolebook_sharing_revision,tableoid) ON res.f00s TO CURRENT_USER",
		);
		expect(await label(w)).toBe("structure:resource:0:privilege_missing");
	});

	test("a concurrent state revocation stops at the read and reports only the responsible phase", async () => {
		for (const [schema, table, phase, relation, familyIndex] of [
			["res", "f00s", "structure", "resource", 0],
			["app", "rb_family", "schema", "ledger_families", null],
			["ctl", "ctl_tenant_writer_barrier", "structure", "control_barrier", null],
			["rolebook", "rb_f00_rolebook_audit", "structure", "sharing_audit", 0],
		] as const) {
			const w = await world();
			const result = await during(
				w,
				`FROM ONLY "${schema}"."${table}" AS r RIGHT JOIN`,
				async () => {
					await w.pool.query(`REVOKE SELECT ON ${schema}.${table} FROM CURRENT_USER`);
				},
			);
			expect<unknown>(result).toStrictEqual({
				catalogMatches: false,
				phase,
				relation,
				familyIndex,
				reason: "privilege_missing",
			});
		}
	});

	test("the owner discards an uncertain rollback and keeps the original read error", async () => {
		const w = await world();
		for (const failRead of [true, false]) {
			const pool = poolOn(w.url, "rolebook");
			const first = new Error("read failed");
			const log: string[] = [];
			pool.on("connect", (client) => {
				const patched = client as unknown as { query: (...args: unknown[]) => unknown };
				const send = patched.query.bind(client);
				patched.query = (...args) => {
					const sql = typeof args[0] === "string" ? args[0] : "";
					log.push(sql);
					if (sql === "ROLLBACK") throw new Error("unconfirmed rollback");
					if (failRead && sql.includes(resourceRead)) throw first;
					return send(...args);
				};
			});
			const run = inspector().inspect(pool as unknown as BindingPgPool);
			if (failRead) await expect(run).rejects.toBe(first);
			else await expect(run).rejects.toThrow(ConsistencyUnavailableError);
			expect(log.filter((sql) => sql === "ROLLBACK")).toHaveLength(1);
			expect(log.filter((sql) => sql.startsWith("BEGIN"))).toHaveLength(1);
			expect(log.at(-1)).toBe("ROLLBACK");
			expect(pool.totalCount).toBe(0);
		}
	});
});

describePg("the composed seam and the read guard", () => {
	test("compose: prior identities accounted for; malformed prior throws", async () => {
		const w = await world();
		await w.pool.query("CREATE TABLE app.rblm_anchor (id text)");
		const plan = planCatalogInspection(captureBinding(options(), context));
		const client = await w.pool.connect();
		try {
			await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			await client.query("SET LOCAL lock_timeout = '5s'");
			await client.query("LOCK TABLE ONLY app.rblm_anchor IN ACCESS SHARE MODE");
			const statements: string[] = [];
			const query = on(client, (sql, rows) => {
				statements.push(sql);
				return rows;
			});
			await plan.compose.lockPostgres(query, "timeout_already_set");
			expect(statements).toHaveLength(32);
			for (const sql of statements)
				expect(sql).toMatch(/^LOCK TABLE ONLY .* IN ACCESS SHARE MODE$/);
			// Observe from a second session: this backend has no snapshot yet.
			const locks = await w.pool.query(
				`SELECT a.backend_xmin IS NULL AS before_snapshot, count(*)::int AS held
 FROM pg_stat_activity a JOIN pg_locks l ON a.pid=l.pid
 WHERE a.pid=$1 AND l.granted AND l.mode='AccessShareLock' AND l.locktype='relation'
 GROUP BY a.backend_xmin`,
				[(client as unknown as { processID: number }).processID],
			);
			expect(locks.rows).toEqual([{ before_snapshot: true, held: 33 }]);
			const { rows } = await client.query("SELECT 'app.rblm_anchor'::regclass::oid::text AS oid");
			const observed = await plan.compose.verifyPostgres(query, [
				{ schema: "app", name: "rblm_anchor", oid: rows[0].oid },
			]);
			expect(observed.observed).toBe(true);
			if (observed.observed) {
				expect(Object.isFrozen(observed)).toBe(true);
				expect(observed.resourceRows).toBe(false);
				expect(observed.deploymentPresent).toBe(false);
				expect(observed.familiesPresent).toBe(false);
				expect(observed.bindingsPresent).toBe(false);
				expect(observed.firstState).toBe(null);
				expect(observed.firstNonLedgerState).toBe(null);
				expect(observed.verified.length).toBe(5 + 9 + 18);
			}
		} finally {
			await rollbackAndRelease(client);
		}
		for (const prior of [
			[{ schema: "app", name: "rblm_anchor", oid: null }],
			[{ schema: "app", name: "rblm_anchor", oid: "0" }],
			"nope",
		]) {
			const second = await w.pool.connect();
			try {
				await second.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				const query = on(second);
				await plan.compose.lockPostgres(query);
				await expect(plan.compose.verifyPostgres(query, prior as never)).rejects.toThrow(
					ConsistencyUnavailableError,
				);
			} finally {
				await rollbackAndRelease(second);
			}
		}
		// Unlocked prior: standalone it is an unknown table.
		expect(await label(w)).toBe("inventory:-:-:boundary_unproven");
		await expect(plan.compose.lockPostgres(on({} as never), "other" as never)).rejects.toThrow(
			ConsistencyUnavailableError,
		);
	});

	test("ledger flags retain controls, codec, history and resource evidence independently", async () => {
		const w = await world();
		const plan = planCatalogInspection(captureBinding(options(), context));
		const observe = async (
			deploymentPresent: boolean,
			familiesPresent: boolean,
			bindingsPresent: boolean,
			nonLedger: string | null,
			resourceRows = false,
		) => {
			const client = await w.pool.connect();
			try {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				const query = on(client);
				await plan.compose.lockPostgres(query);
				const result = await plan.compose.verifyPostgres(query, []);
				if (!result.observed) throw new Error(result.refusal.reason);
				const firstNonLedgerState =
					nonLedger === null
						? null
						: { relation: nonLedger, familyIndex: nonLedger.startsWith("sharing_") ? 0 : null };
				const firstState = deploymentPresent
					? { relation: "ledger_deployment", familyIndex: null }
					: familiesPresent
						? { relation: "ledger_families", familyIndex: null }
						: firstNonLedgerState;
				expect(result).toMatchObject({
					deploymentPresent,
					familiesPresent,
					bindingsPresent,
					firstState,
					firstNonLedgerState,
					resourceRows,
					firstResource: resourceRows ? 0 : null,
				});
				expect(Object.isFrozen(result.firstNonLedgerState)).toBe(true);
			} finally {
				await rollbackAndRelease(client);
			}
		};
		await observe(false, false, false, null);
		await w.pool.query("INSERT INTO app.rb_deployment VALUES ('dep','x','{}','{}')");
		await observe(true, false, false, null);
		await w.pool.query("INSERT INTO app.rb_family VALUES ('dep','f','{}','x')");
		await observe(true, true, false, null);
		await w.pool.query(
			`INSERT INTO res.f00s VALUES ('${TENANT}','r','1'); INSERT INTO rolebook.rb_f00_rolebook_import_receipt VALUES ('${TENANT}','a','b','c','d',0,'e','f','g','h')`,
		);
		await observe(true, true, false, "sharing_importReceipt", true);
		await w.pool.query(
			"INSERT INTO app.rb_binding VALUES ('dep','t','user','u','single',1,'s',NULL,NULL)",
		);
		await observe(true, true, true, "sharing_importReceipt", true);
		const codec = "ctl.ctl_tenant_key_codec";
		for (const fields of ["state='repair_required',codec=NULL", "state='bound',codec='uuid'"]) {
			await quietly(w, codec, `UPDATE ${codec} SET ${fields}`);
			await observe(true, true, true, "control_tenantKeyCodec", true);
		}
		await w.pool.query("INSERT INTO ctl.ctl_tenant_writer_barrier(tenant_id) VALUES('t')");
		await observe(true, true, true, "control_barrier", true);
		expect(await label(w)).toBe("state:ledger_deployment:-:state_nonempty:true");
	});

	test("an origin privilege denied in the preflight or by a race is a privilege refusal", async () => {
		const w = await world();
		const plan = planCatalogInspection(captureBinding(options(), context));
		const denied = Object.assign(new Error("permission denied"), { code: "42501" });
		const rewrites: ((sql: string, rows: Row[]) => Row[])[] = [
			(sql, rows) => (sql.includes("has_function_privilege") ? [{ allowed: false }] : rows),
			(sql, rows) => {
				if (sql.includes("system_identifier")) throw denied;
				return rows;
			},
		];
		for (const rewrite of rewrites) {
			const client = await w.pool.connect();
			try {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				const query = on(client, rewrite);
				await plan.compose.lockPostgres(query);
				expect(await plan.compose.verifyPostgres(query, [])).toStrictEqual({
					observed: false,
					refusal: {
						catalogMatches: false,
						phase: "seed",
						relation: "access_delivery_origin",
						familyIndex: null,
						reason: "privilege_missing",
					},
				});
			} finally {
				await rollbackAndRelease(client);
			}
		}
	});

	test("rewritten evidence throws: row type, table OID, emptiness marker, lock sets", async () => {
		const w = await world();
		const plan = planCatalogInspection(captureBinding(options(), context));
		const rewrites: [string, (sql: string, rows: Row[]) => Row[]][] = [
			[
				"type",
				(sql, rows) =>
					sql.includes("AS rb_type") ? rows.map((row) => ({ ...row, rb_type: "1" })) : rows,
			],
			[
				"empty",
				(sql, rows) =>
					sql.includes("AS rb_type") ? rows.map((row) => ({ ...row, rb_empty: "yes" })) : rows,
			],
			[
				"tableoid",
				(sql, rows) =>
					sql.includes("AS rb_type")
						? rows.map((row) => ({ ...row, rb_empty: false, rb_tableoid: "1" }))
						: rows,
			],
			[
				"unexpected privilege row",
				(sql, rows) => (sql.includes("FOR SHARE OF") ? [{ rb_locked: 1 }] : rows),
			],
			...["3F000", "42P01", "42809", "0A000"].map(
				(code): [string, (sql: string, rows: Row[]) => Row[]] => [
					code,
					(sql, rows) => {
						if (sql.includes("FOR SHARE OF"))
							throw Object.assign(new Error("lost relation"), { code });
						return rows;
					},
				],
			),
			["reltype", (sql, rows) => (sql.includes("reltype") ? rows.slice(1) : rows)],
			["locks", (sql, rows) => (sql.includes("pg_locks") ? [...rows, ...rows] : rows)],
			["resolution", (sql, rows) => (sql.includes("json_to_recordset") ? [] : rows)],
			["privilege", (sql, rows) => (sql.includes("has_function_privilege") ? [] : rows)],
			["cluster", (sql, rows) => (sql.includes("pg_control_system()") ? [{ id: "x" }] : rows)],
			[
				"codec",
				(sql, rows) =>
					sql.includes("rb_codec_null")
						? rows.map((row) => ({ ...row, rb_codec_null: "t" }))
						: rows,
			],
			[
				"codec value",
				(sql, rows) =>
					sql.includes("rb_codec_null")
						? rows.map((row) => ({ ...row, rb_codec_null: true, rb_codec: "uuid" }))
						: rows,
			],
		];
		for (const [name, rewrite] of rewrites) {
			const client = await w.pool.connect();
			try {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				const query = on(client, rewrite);
				await plan.compose.lockPostgres(query);
				await expect([name, plan.compose.verifyPostgres(query, [])][1]).rejects.toThrow(
					ConsistencyUnavailableError,
				);
			} finally {
				await rollbackAndRelease(client);
			}
		}
	});

	test("the facade refuses a pipelined or non-pool connection and needs no callbacks", async () => {
		const w = await world();
		await expect(inspector().inspect({} as never)).rejects.toThrow();
		expect(await label(w)).toBe("match");
		const built = inspector();
		expect(Object.isFrozen(built)).toBe(true);
		expect(built.dialect).toBe("postgres");
		expect(callbacks).toEqual([]);
	});
});
