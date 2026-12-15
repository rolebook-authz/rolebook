import { expect, test } from "bun:test";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import pg from "pg";
import { captureBinding } from "../src/membership-binding-config.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import { planDeploymentAnchor } from "../src/membership-deployment-anchor-plan.js";
import {
	type AnchorReason,
	createMembershipDeploymentAnchorInspector as inspector,
} from "../src/membership-deployment-anchor.js";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import { resolveTables } from "../src/tables.js";
import {
	createScratchDatabase,
	createScratchRole,
	requireSetupCapabilities,
	SETUP_CAPS,
	SETUP_URL,
} from "./pg-setup.js";

requireSetupCapabilities("deployment anchor");
const context = { tables: resolveTables({ schema: "Source" }), dialect: "postgres" as const };
const ledger = {
	schema: "Ledger",
	deployment: "Deployment",
	families: "Families",
	bindings: "Bindings",
};
const target = "rolebook_membership.rblm_deployment_anchor";
const options = {
	ledger,
	tenancy: { mode: "single", tenantId: "workspace" },
	deploymentId: "\uFEFF opaque e\u0301 ",
	catalog: {
		resourceTypes: ["item"],
		sharingSchema: "Sharing",
		descriptors: {
			item: {
				resourceType: "item",
				table: ["Resources", "Items"],
				tenantColumn: "tenant_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "rb_item",
				tenantSqlType: "text",
				resourceSqlType: "text",
				hierarchyControl: { schema: "Control", prefix: "ctl" },
				resourceFromRow() {
					throw Error("unexpected callback");
				},
			},
		},
	},
};
const names = ['"Ledger"."Deployment"', '"Ledger"."Families"', '"Ledger"."Bindings"'] as const;
async function ledgerOids(client: pg.PoolClient) {
	const oid = async (name: string): Promise<string> =>
		(await client.query("SELECT $1::regclass::oid::text AS oid", [name])).rows[0].oid;
	return [await oid(names[0]), await oid(names[1]), await oid(names[2])] as const;
}
async function expectUnavailable(binding: Promise<void>) {
	await expect(binding).rejects.toBeInstanceOf(ConsistencyUnavailableError);
	await expect(binding).rejects.toMatchObject({ reason: "dependency_unavailable" });
}
const migration = createMembershipLedgerMigrator({ dialect: "postgres", ledger });
const withDatabase = test.skipIf(!SETUP_CAPS.createdb);
for (const mode of ["single", "membership-table"]) {
	withDatabase(
		`PostgreSQL seal, rollback, immutable replay and catalog drift: ${mode}`,
		async () => {
			const config =
				mode === "single"
					? options
					: {
							...options,
							tenancy: {
								mode,
								membership: { table: "member", tenant: "tenant", subject: "uid", tenure: "id" },
							},
						};
			const c = captureBinding(config, context);
			const plan = planDeploymentAnchor(c);
			const observe = inspector(config, context);
			const database = await createScratchDatabase(
				`anchor_${crypto.randomUUID().replaceAll("-", "")}`,
			);
			const pool = new pg.Pool({ connectionString: database.url, max: 2 });
			const db = pool as unknown as BindingPgPool;
			try {
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "namespace_missing",
				});
				await pool.query(
					'CREATE SCHEMA rolebook_membership; CREATE SCHEMA "Ledger"; CREATE TABLE public.source_user (id int)',
				);
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "anchor_missing",
				});
				expect(await migration.apply(db)).toEqual({ status: "created" });
				const client = await pool.connect();
				const q: InspectionQuery = async (sql, values) =>
					(await client.query(sql, [...values])).rows;
				try {
					for (const finish of ["ROLLBACK", "COMMIT"]) {
						await client.query("BEGIN");
						await client.query("SET LOCAL search_path = public, pg_catalog");
						for (const name of names)
							await client.query(`LOCK TABLE ONLY ${name} IN SHARE ROW EXCLUSIVE MODE`);
						for (const name of names)
							await client.query(`LOCK TABLE ONLY ${name} IN ACCESS SHARE MODE`);
						const oids = await ledgerOids(client);
						await client.query('INSERT INTO "Ledger"."Deployment" VALUES ($1,$2,$3,$4)', [
							c.deploymentId,
							"enrolled",
							c.expectedSource,
							c.expectedCatalog,
						]);
						const reads = [...oids];
						const fences = [...oids];
						if (finish === "COMMIT") {
							// Families has just its PK. Planning a read on Deployment also opens its singleton index.
							await client.query('SELECT * FROM "Ledger"."Families" LIMIT 1');
							const index = (
								await client.query(
									"SELECT indexrelid::text AS oid FROM pg_index WHERE indrelid=$1::oid AND indisprimary",
									[oids[1]],
								)
							).rows[0].oid;
							reads.push(index);
							await client.query("LOCK TABLE public.source_user IN SHARE ROW EXCLUSIVE MODE");
							await client.query("LOCK TABLE public.source_user IN ACCESS SHARE MODE");
							const source = (
								await client.query("SELECT 'public.source_user'::regclass::oid::text AS oid")
							).rows[0].oid;
							reads.push(source);
							fences.push(source);
							await client.query('LOCK TABLE ONLY "Ledger"."Bindings" IN ROW EXCLUSIVE MODE');
							await client.query("SAVEPOINT unrelated_write");
							await client.query("LOCK TABLE public.source_user IN ROW EXCLUSIVE MODE");
							await expectUnavailable(plan.compose.bindPostgres(q, oids, reads, fences));
							await client.query("ROLLBACK TO unrelated_write; RELEASE unrelated_write");
						}
						if (finish === "ROLLBACK") {
							for (const mode of ["AccessShareLock", "ShareRowExclusiveLock"]) {
								for (const fault of ["missing", "extra", "undeclared", "post-create"]) {
									await client.query("SAVEPOINT lock_fault");
									let created: unknown;
									const injected: InspectionQuery = async (sql, args) => {
										const rows = await q(sql, args);
										if (
											sql.includes("pg_catalog.to_regclass($2)") &&
											args[0]?.includes("rblm_deployment_anchor")
										)
											created = rows[0]?.oid;
										if (!sql.includes("pg_catalog.pg_locks") || !sql.includes(`'${mode}'`))
											return rows;
										if (fault === "post-create") return rows.filter((row) => row.oid !== created);
										if (fault === "missing") return rows.slice(1);
										if (fault === "undeclared" && mode === "AccessShareLock") return rows;
										return [...rows, { oid: "4294967295" }];
									};
									const extra = fault === "undeclared" ? [...oids, "4294967295"] : oids;
									await expectUnavailable(
										plan.compose.bindPostgres(
											injected,
											oids,
											mode === "AccessShareLock" ? extra : oids,
											mode === "ShareRowExclusiveLock" ? extra : oids,
										),
									);
									if (fault === "post-create") expect(created).toBeString();
									await client.query("ROLLBACK TO lock_fault; RELEASE lock_fault");
									expect(
										(await client.query("SELECT to_regclass($1) AS slot", [target])).rows[0].slot,
									).toBeNull();
								}
							}
						}
						await plan.compose.bindPostgres(q, oids, reads, fences);
						expect((await client.query("SHOW search_path")).rows[0].search_path).toBe(
							"public, pg_catalog",
						);
						expect(
							(await pool.query("SELECT to_regclass($1) AS slot", [target])).rows[0].slot,
						).toBeNull();
						await client.query(finish);
					}
					await client.query("BEGIN");
					expect(await plan.compose.inventoryPostgres(q)).toEqual({ state: "present" });
					await client.query("ROLLBACK");
					const beginRead = async (run: InspectionQuery) => {
						await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
						expect(await plan.compose.lockPostgres(run)).toEqual({ locked: true });
						for (const name of names)
							await client.query(`LOCK TABLE ONLY ${name} IN ACCESS SHARE MODE`);
						const oids = await ledgerOids(client);
						const anchor = await plan.compose.verifyPostgres(run, oids);
						if ("reason" in anchor) throw Error(anchor.reason);
						expect(Object.isFrozen(anchor)).toBe(true);
						return { oids, anchor };
					};
					const previous = await beginRead(q);
					await client.query("ROLLBACK");
					let reads = 0;
					const next: InspectionQuery = (sql, args) => {
						if (sql.startsWith("SELECT r.tableoid")) reads++;
						return q(sql, args);
					};
					const { oids, anchor } = await beginRead(next);
					const held = [...oids, anchor.oid];
					const other = await planDeploymentAnchor(c).compose.verifyPostgres(next, oids);
					if ("reason" in other) throw Error(other.reason);
					for (const invalid of [previous.anchor, other, { ...anchor, aux: ["4294967295"] }]) {
						await expect(
							plan.compose.readPostgres(next, invalid, oids, held),
						).rejects.toMatchObject({ reason: "dependency_unavailable" });
						expect(reads).toBe(0);
					}
					expect(await plan.compose.readPostgres(next, anchor, oids, held)).toEqual({
						anchorMatches: true,
					});
					expect(reads).toBe(2);
					await client.query("ROLLBACK");
					for (const fault of [
						"tableoid",
						"extra lock",
						"lost lock",
						"duplicate lock",
						"bad encoding",
						"empty substitute",
						"replaced anchor",
					]) {
						await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
						let read = false;
						const traced: string[] = [];
						await expect(
							plan.postgres(async (sql, args) => {
								traced.push(sql);
								const rows = await q(sql, args);
								if (sql.startsWith("SELECT r.tableoid")) {
									read = true;
									if (fault === "empty substitute") return [];
									if (fault === "tableoid") return [{ ...rows[0], rb_tableoid: "1" }];
									if (fault === "bad encoding") return [{ ...rows[0], rb_server_encoding: "bad" }];
								}
								if (
									read &&
									fault === "replaced anchor" &&
									sql.includes("pg_catalog.to_regclass($2)")
								)
									return [{ ...rows[0], oid: "4294967295" }];
								if (read && sql.includes("pg_catalog.pg_locks")) {
									if (fault === "empty substitute") return [...rows, { oid: "4294967295" }];
									if (fault === "extra lock") return [...rows, { oid: "4294967295" }];
									if (fault === "lost lock") return [];
									if (fault === "duplicate lock") return [...rows, ...rows];
								}
								return rows;
							}),
						).rejects.toThrow();
						expect(traced.slice(0, 5)).toEqual([
							"SET LOCAL lock_timeout = '5s'",
							...['"rolebook_membership"."rblm_deployment_anchor"', ...names].map(
								(name) => `LOCK TABLE ONLY ${name} IN ACCESS SHARE MODE`,
							),
						]);
						await client.query("ROLLBACK");
					}
				} finally {
					client.release(true);
				}
				expect(await observe.inspect(db)).toEqual({ anchorMatches: true });
				expect(await migration.validate(db)).toEqual({ status: "migrated" });
				expect(await migration.apply(db)).toEqual({ status: "already_migrated" });
				for (const sql of [
					`DELETE FROM ${target}`,
					`UPDATE ${target} SET singleton=1 WHERE false`,
					`INSERT INTO ${target} SELECT * FROM ${target} ON CONFLICT DO NOTHING`,
					`TRUNCATE ${target}`,
				]) {
					await expect(pool.query(sql)).rejects.toMatchObject({
						code: "55000",
						message: "immutable deployment anchor",
					});
				}
				expect(await inspector({ ...config, deploymentId: "other" }, context).inspect(db)).toEqual({
					anchorMatches: false,
					reason: "deployment_mismatch",
				});
				const drift = async (sql: string, reason: AnchorReason, restore: string) => {
					await pool.query(sql);
					expect(await observe.inspect(db)).toEqual({ anchorMatches: false, reason });
					await pool.query(restore);
				};
				await drift(
					"GRANT USAGE ON SCHEMA rolebook_membership TO PUBLIC",
					"unsafe_privileges",
					"REVOKE USAGE ON SCHEMA rolebook_membership FROM PUBLIC",
				);
				await drift(
					`GRANT SELECT ON ${target} TO PUBLIC`,
					"unsafe_privileges",
					`REVOKE SELECT ON ${target} FROM PUBLIC`,
				);
				await drift(
					"CREATE TABLE public.rblm_deployment_anchor(x int)",
					"resolution_mismatch",
					"DROP TABLE public.rblm_deployment_anchor",
				);
				await drift(
					"CREATE FUNCTION rolebook_membership.rblm_anchor_refuse(int) RETURNS int LANGUAGE sql AS 'SELECT 1'",
					"name_conflict",
					"DROP FUNCTION rolebook_membership.rblm_anchor_refuse(int)",
				);
				await drift(
					"ALTER FUNCTION rolebook_membership.rblm_anchor_refuse() SECURITY DEFINER",
					"trigger_mismatch",
					"ALTER FUNCTION rolebook_membership.rblm_anchor_refuse() SECURITY INVOKER",
				);
				await drift(
					`ALTER TABLE ${target} ENABLE ROW LEVEL SECURITY`,
					"relation_incompatible",
					`ALTER TABLE ${target} DISABLE ROW LEVEL SECURITY`,
				);
				await drift(
					`ALTER TABLE ${target} ALTER COLUMN singleton SET DEFAULT 1`,
					"relation_incompatible",
					`ALTER TABLE ${target} ALTER COLUMN singleton DROP DEFAULT`,
				);
				await drift(
					`ALTER TABLE ${target} DROP CONSTRAINT rblm_anchor_one, ADD CONSTRAINT rblm_anchor_one CHECK (singleton > 0)`,
					"relation_incompatible",
					`ALTER TABLE ${target} DROP CONSTRAINT rblm_anchor_one, ADD CONSTRAINT rblm_anchor_one CHECK (singleton = 1)`,
				);
				await drift(
					`ALTER TABLE "Ledger"."Bindings" RENAME TO old_bindings; CREATE TABLE "Ledger"."Bindings" (LIKE "Ledger".old_bindings INCLUDING ALL)`,
					"ledger_mismatch",
					`DROP TABLE "Ledger"."Bindings"; ALTER TABLE "Ledger".old_bindings RENAME TO "Bindings"`,
				);
				await drift(
					`UPDATE "Ledger"."Deployment" SET status='inactive'`,
					"deployment_mismatch",
					`UPDATE "Ledger"."Deployment" SET status='enrolled'`,
				);
				expect(await observe.inspect(db)).toEqual({ anchorMatches: true });
				await drift(
					"GRANT EXECUTE ON FUNCTION rolebook_membership.rblm_anchor_refuse() TO PUBLIC",
					"unsafe_privileges",
					"REVOKE EXECUTE ON FUNCTION rolebook_membership.rblm_anchor_refuse() FROM PUBLIC",
				);
				await drift(
					`ALTER TABLE ${target} ENABLE TRIGGER rblm_anchor_immutable`,
					"trigger_mismatch",
					`ALTER TABLE ${target} ENABLE ALWAYS TRIGGER rblm_anchor_immutable`,
				);
				await drift(
					`ALTER TABLE ${target} ADD COLUMN bad text`,
					"relation_incompatible",
					`ALTER TABLE ${target} DROP COLUMN bad`,
				);
				expect(await observe.inspect(db)).toEqual({
					anchorMatches: false,
					reason: "relation_incompatible",
				});
			} finally {
				await pool.end();
				await database.drop();
			}
		},
		30000,
	);
}

// This fixture is authored independently of the writer and its DDL constants.
const guard = "rolebook_membership.rblm_anchor_refuse()";
const trigger = "rblm_anchor_immutable";
const canonical = `
 CREATE SCHEMA rolebook_membership;
 CREATE TABLE ${target} (
 singleton smallint NOT NULL, format_version smallint NOT NULL,
 deployment_id text COLLATE "C" NOT NULL, ledger_schema text COLLATE "C" NOT NULL,
 deployment_table text COLLATE "C" NOT NULL, families_table text COLLATE "C" NOT NULL,
 bindings_table text COLLATE "C" NOT NULL, source text COLLATE "C" NOT NULL,
 catalog text COLLATE "C" NOT NULL, deployment_oid oid NOT NULL, families_oid oid NOT NULL, bindings_oid oid NOT NULL,
 CONSTRAINT rblm_anchor_pk PRIMARY KEY(singleton),
 CONSTRAINT rblm_anchor_one CHECK(singleton=1),
 CONSTRAINT rblm_anchor_v1 CHECK(format_version=1),
 CONSTRAINT rblm_anchor_id CHECK(octet_length(deployment_id)>0),
 CONSTRAINT rblm_anchor_names CHECK(
 octet_length(ledger_schema) BETWEEN 1 AND 63 AND
 octet_length(deployment_table) BETWEEN 1 AND 63 AND
 octet_length(families_table) BETWEEN 1 AND 63 AND
 octet_length(bindings_table) BETWEEN 1 AND 63 AND
 deployment_table<>families_table AND deployment_table<>bindings_table AND families_table<>bindings_table),
 CONSTRAINT rblm_anchor_json CHECK(source IS JSON OBJECT AND catalog IS JSON OBJECT)
 );
 CREATE FUNCTION ${guard} RETURNS trigger LANGUAGE plpgsql
 SET search_path = pg_catalog, pg_temp
 AS $$BEGIN RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'immutable deployment anchor'; END;$$;
 REVOKE ALL ON FUNCTION ${guard} FROM PUBLIC;
 INSERT INTO ${target}
 SELECT 1,1,deployment_id,'Ledger','Deployment','Families','Bindings',source,catalog,
 '"Ledger"."Deployment"'::regclass, '"Ledger"."Families"'::regclass, '"Ledger"."Bindings"'::regclass
 FROM "Ledger"."Deployment";
 CREATE TRIGGER ${trigger} BEFORE DELETE OR TRUNCATE OR INSERT OR UPDATE ON ${target}
 FOR EACH STATEMENT EXECUTE FUNCTION ${guard};
 ALTER TABLE ${target} ENABLE ALWAYS TRIGGER ${trigger}`;

const captured = captureBinding(options, context);
const observer = inspector(options, context);
const refused = (reason: AnchorReason) => ({ anchorMatches: false as const, reason });
async function fixture(run: (pool: pg.Pool, db: BindingPgPool, url: string) => Promise<void>) {
	const database = await createScratchDatabase(`anchor_${crypto.randomUUID().replaceAll("-", "")}`);
	const pool = new pg.Pool({ connectionString: database.url, max: 3 });
	const db = pool as unknown as BindingPgPool;
	try {
		await pool.query('CREATE SCHEMA "Ledger"');
		expect(await migration.apply(db)).toEqual({ status: "created" });
		await pool.query('INSERT INTO "Ledger"."Deployment" VALUES ($1,$2,$3,$4)', [
			captured.deploymentId,
			"enrolled",
			captured.expectedSource,
			captured.expectedCatalog,
		]);
		await pool.query(canonical);
		expect(await observer.inspect(db)).toEqual({ anchorMatches: true });
		await run(pool, db, database.url);
	} finally {
		await pool.end();
		await database.drop();
	}
}

withDatabase(
	"independent seal, CHECK expressions, guard metadata and reserved namespace",
	async () => {
		await fixture(async (pool, db) => {
			expect(await migration.validate(db)).toEqual({ status: "migrated" });
			expect(await migration.apply(db)).toEqual({ status: "already_migrated" });
			const incompatible = "relation_incompatible";
			const badGuard = "trigger_mismatch";
			const changes: [string, AnchorReason][] = [
				...Object.entries({
					one: "singleton>=1",
					v1: "format_version>=1",
					id: "octet_length(deployment_id)>=0",
					names: "ledger_schema<>''",
					json: "source IS JSON AND catalog IS JSON",
				}).map(([key, expr]): [string, AnchorReason] => [
					`ALTER TABLE ${target} DROP CONSTRAINT rblm_anchor_${key}, ADD CONSTRAINT rblm_anchor_${key} CHECK (${expr})`,
					incompatible,
				]),
				[
					`ALTER TABLE ${target} DROP CONSTRAINT rblm_anchor_one, ADD CONSTRAINT rblm_anchor_one CHECK (singleton=1) NO INHERIT`,
					incompatible,
				],
				[
					`ALTER TABLE ${target} DROP CONSTRAINT rblm_anchor_v1, ADD CONSTRAINT rblm_anchor_v1 CHECK (format_version=1) NOT VALID`,
					incompatible,
				],
				[
					`CREATE OR REPLACE FUNCTION ${guard} RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$BEGIN RETURN NULL; END;$$`,
					badGuard,
				],
				...[
					"SET search_path=public",
					"SECURITY DEFINER",
					"STRICT",
					"STABLE",
					"IMMUTABLE",
					"PARALLEL SAFE",
					"PARALLEL RESTRICTED",
				].map((change): [string, AnchorReason] => [`ALTER FUNCTION ${guard} ${change}`, badGuard]),
				[`ALTER TABLE ${target} DISABLE TRIGGER ${trigger}`, badGuard],
				[`ALTER TABLE ${target} ENABLE REPLICA TRIGGER ${trigger}`, badGuard],
				[
					`DROP TRIGGER ${trigger} ON ${target}; CREATE TRIGGER ${trigger} BEFORE INSERT OR DELETE OR UPDATE ON ${target} EXECUTE FUNCTION ${guard}; ALTER TABLE ${target} ENABLE ALWAYS TRIGGER ${trigger}`,
					badGuard,
				],
				[`CREATE TRIGGER extra BEFORE INSERT ON ${target} EXECUTE FUNCTION ${guard}`, badGuard],
				[`CREATE COLLATION rolebook_membership.extra FROM pg_catalog."C"`, "name_conflict"],
				[`CREATE TYPE rolebook_membership.extra AS ENUM ('x')`, "name_conflict"],
				[
					`ALTER TABLE ${target} DISABLE TRIGGER ${trigger}; DELETE FROM ${target}; ALTER TABLE ${target} ENABLE ALWAYS TRIGGER ${trigger}`,
					"anchor_corrupt",
				],
				[`GRANT SELECT(tableoid) ON ${target} TO PUBLIC`, "unsafe_privileges"],
				[
					`ALTER DEFAULT PRIVILEGES IN SCHEMA rolebook_membership GRANT INSERT ON TABLES TO PUBLIC`,
					"unsafe_privileges",
				],
			];
			for (const [sql, reason] of changes) {
				await pool.query(sql);
				expect(await observer.inspect(db), sql).toEqual(refused(reason));
				if (sql.startsWith("ALTER DEFAULT"))
					await pool.query(
						"ALTER DEFAULT PRIVILEGES IN SCHEMA rolebook_membership REVOKE INSERT ON TABLES FROM PUBLIC",
					);
				await pool.query(`DROP SCHEMA rolebook_membership CASCADE; ${canonical}`);
			}
			expect(await observer.inspect(db)).toEqual({ anchorMatches: true });
		});
	},
	30000,
);

withDatabase(
	"lockable views and ledger shape take precedence over anchor metadata",
	async () => {
		await fixture(async (pool, db) => {
			await pool.query(
				`ALTER TABLE ${target} DISABLE TRIGGER ${trigger}; ALTER TABLE ${names[2]} RENAME TO original; CREATE VIEW ${names[2]} AS SELECT 1 AS dummy`,
			);
			expect(await observer.inspect(db)).toEqual(refused("relation_incompatible"));
			await pool.query(
				`DROP VIEW ${names[2]}; ALTER TABLE "Ledger".original RENAME TO "Bindings"; DROP TABLE ${target}; CREATE VIEW ${target} AS SELECT 1 AS dummy`,
			);
			expect(await observer.inspect(db)).toEqual(refused("relation_incompatible"));
			await pool.query(
				`CREATE TABLE public.extra(dummy int); CREATE OR REPLACE VIEW ${target} AS SELECT dummy FROM public.extra`,
			);
			await expect(observer.inspect(db)).rejects.toBeInstanceOf(ConsistencyUnavailableError);
		});
	},
	15000,
);

withDatabase(
	"live lock timeout and committed schema rename before the post-read identity check",
	async () => {
		await fixture(async (pool, db) => {
			const client = await pool.connect();
			try {
				await client.query("BEGIN");
				await client.query(`LOCK TABLE ${target} IN ACCESS EXCLUSIVE MODE`);
				await expect(observer.inspect(db)).rejects.toMatchObject({ code: "55P03" });
				await client.query("ROLLBACK");
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				let renamed = false;
				const run: InspectionQuery = async (sql, args) => {
					const result = await client.query(sql, [...args]);
					if (!renamed && sql.startsWith("SELECT r.tableoid")) {
						await pool.query(
							"ALTER SCHEMA rolebook_membership RENAME TO moved; CREATE SCHEMA rolebook_membership; CREATE TABLE rolebook_membership.rblm_deployment_anchor (LIKE moved.rblm_deployment_anchor)",
						);
						renamed = true;
					}
					return result.rows;
				};
				await expect(planDeploymentAnchor(captured).postgres(run)).rejects.toBeInstanceOf(
					ConsistencyUnavailableError,
				);
				expect(renamed).toBe(true);
				await client.query("ROLLBACK");
			} finally {
				client.release(true);
			}
		});
	},
	20000,
);

const withRoles = test.skipIf(!SETUP_CAPS.createdb || !SETUP_CAPS.createrole);
withRoles(
	"quoted owner identity, restricted reader and unsafe grants",
	async () => {
		await fixture(async (pool, db, url) => {
			const role = await createScratchRole(
				`MixedCaseAnchor_${crypto.randomUUID().replaceAll("-", "")}`,
				"public",
			);
			const reader = `"${role.name}"`;
			const restricted = new pg.Pool({ connectionString: url, max: 1 });
			const read = async () => {
				await restricted.query(`SET ROLE ${reader}`);
				return observer.inspect(restricted as unknown as BindingPgPool);
			};
			try {
				await pool.query(
					`GRANT USAGE ON SCHEMA "Ledger",rolebook_membership TO ${reader}; GRANT SELECT ON ${target},${names.join(",")} TO ${reader}`,
				);
				expect(await read()).toEqual({ anchorMatches: true });
				for (const schema of ['"Ledger"', "rolebook_membership"]) {
					await pool.query(`REVOKE USAGE ON SCHEMA ${schema} FROM ${reader}`);
					expect(await read()).toEqual(refused("privilege_missing"));
					await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${reader}`);
				}
				for (const table of [target, ...names]) {
					await pool.query(`REVOKE SELECT ON ${table} FROM ${reader}`);
					expect(await read()).toEqual(refused("privilege_missing"));
					await pool.query(`GRANT SELECT ON ${table} TO ${reader}`);
				}
				for (const fields of [
					"deployment_id,status,source,catalog",
					"deployment_id,status,source,tableoid",
				]) {
					await pool.query(
						`REVOKE SELECT ON ${names[0]} FROM ${reader}; GRANT SELECT(${fields}) ON ${names[0]} TO ${reader}`,
					);
					expect(await read()).toEqual(refused("privilege_missing"));
					await pool.query(
						`REVOKE SELECT(${fields}) ON ${names[0]} FROM ${reader}; GRANT SELECT ON ${names[0]} TO ${reader}`,
					);
				}
				expect(await read()).toEqual({ anchorMatches: true });
				for (const [grant, revoke] of [
					[`GRANT UPDATE ON ${target} TO ${reader}`, `REVOKE UPDATE ON ${target} FROM ${reader}`],
					[
						`GRANT SELECT ON ${target} TO ${reader} WITH GRANT OPTION`,
						`REVOKE GRANT OPTION FOR SELECT ON ${target} FROM ${reader}`,
					],
					[
						`GRANT SELECT(tableoid) ON ${target} TO ${reader}`,
						`REVOKE SELECT(tableoid) ON ${target} FROM ${reader}`,
					],
					[
						`GRANT EXECUTE ON FUNCTION ${guard} TO ${reader}`,
						`REVOKE EXECUTE ON FUNCTION ${guard} FROM ${reader}`,
					],
					[
						`GRANT CREATE ON SCHEMA rolebook_membership TO ${reader}`,
						`REVOKE CREATE ON SCHEMA rolebook_membership FROM ${reader}`,
					],
				] as const) {
					await pool.query(grant);
					expect(await observer.inspect(db), grant).toEqual(refused("unsafe_privileges"));
					await pool.query(revoke);
					expect(await observer.inspect(db), revoke).toEqual({ anchorMatches: true });
				}
				await pool.query(
					`GRANT CREATE ON SCHEMA rolebook_membership TO ${reader}; ALTER FUNCTION ${guard} OWNER TO ${reader}; REVOKE CREATE ON SCHEMA rolebook_membership FROM ${reader}`,
				);
				expect(await observer.inspect(db)).toEqual(refused("trigger_mismatch"));
				// Only the fixture owner can grant CREATE on this disposable database.
				const setup = new pg.Client({ connectionString: SETUP_URL });
				await setup.connect();
				try {
					await setup.query(
						`GRANT CREATE ON DATABASE "${new URL(url).pathname.slice(1)}" TO ${reader}`,
					);
					try {
						await pool.query("DROP SCHEMA rolebook_membership CASCADE");
						await restricted.query(`SET ROLE ${reader}; CREATE SCHEMA rolebook_membership`);
					} finally {
						await setup.query(
							`REVOKE CREATE ON DATABASE "${new URL(url).pathname.slice(1)}" FROM ${reader}`,
						);
					}
				} finally {
					await setup.end();
				}
				const client = await restricted.connect();
				try {
					await client.query("BEGIN");
					const q: InspectionQuery = async (sql, args) => (await client.query(sql, [...args])).rows;
					expect(await planDeploymentAnchor(captured).compose.inventoryPostgres(q)).toEqual({
						state: "vacant",
					});
					await client.query("ROLLBACK");
				} finally {
					client.release(true);
				}
			} finally {
				await restricted.end();
				const cleanup = await pool.connect();
				try {
					// The contract role can SET ROLE but does not inherit the reader's privileges.
					await cleanup.query(`SET ROLE ${reader}`);
					try {
						await cleanup.query(`DROP OWNED BY ${reader} CASCADE`);
					} finally {
						await cleanup.query("RESET ROLE");
					}
					// DROP OWNED removes the membership schema once the reader owns it.
					for (const schema of ['"Ledger"', "rolebook_membership"]) {
						const { rows } = await cleanup.query(
							"SELECT to_regnamespace($1) IS NOT NULL AS present",
							[schema],
						);
						if (!rows[0].present) continue;
						await cleanup.query(
							`REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${reader};
							 REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${schema} FROM ${reader};
							 REVOKE ALL ON SCHEMA ${schema} FROM ${reader}`,
						);
					}
				} finally {
					cleanup.release(true);
				}
				await role.drop(pool);
			}
		});
	},
	30000,
);

withDatabase(
	"catalog and row faults are diagnosed before accepting a seal",
	async () => {
		await fixture(async (pool) => {
			const client = await pool.connect();
			const plan = planDeploymentAnchor(captured);
			const run: InspectionQuery = async (sql, args) => (await client.query(sql, [...args])).rows;
			try {
				// Simulate catalog combinations that a restricted fixture owner cannot create
				// through DDL. Keep the actual predicates and all other catalog rows intact.
				for (const [field, substitute, reason] of [
					["p.proleakproof", "true", "trigger_mismatch"],
					["o.opcnamespace", "'public'::regnamespace", "relation_incompatible"],
					["i.indpred", "'predicate'::text", "relation_incompatible"],
				] as const) {
					await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
					let injected = false;
					const result = await plan.postgres((sql, args) => {
						if (sql.includes(field)) injected = true;
						return run(sql.replace(field, substitute), args);
					});
					expect(injected).toBe(true);
					expect(result).toEqual(refused(reason));
					await client.query("ROLLBACK");
				}
				for (const seal of [true, false]) {
					for (const fault of [
						"none",
						"two",
						"malformed",
						"null",
						"source",
						"catalog",
						"deployment_id",
						"wrong tableoid",
						"zero-row substitution",
					]) {
						await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
						let injected = false;
						const inspect = plan.postgres(async (sql, args) => {
							const rows = await run(sql, args);
							if (
								injected &&
								fault === "zero-row substitution" &&
								sql.includes("pg_catalog.pg_locks")
							)
								return [...rows, { oid: "4294967295" }];
							if (!sql.startsWith("SELECT r.tableoid") || sql.includes("r.singleton") !== seal)
								return rows;
							injected = true;
							const row = rows[0];
							switch (fault) {
								case "none":
								case "zero-row substitution":
									return [];
								case "two":
									return [...rows, ...rows];
								case "malformed":
									return [{ ...row, source: 123 }];
								case "null":
									return [{ ...row, catalog: null }];
								case "wrong tableoid":
									return [{ ...row, rb_tableoid: "1" }];
								default:
									return [{ ...row, [fault]: "{}" }];
							}
						});
						if (fault === "wrong tableoid" || fault === "zero-row substitution") {
							await expect(inspect).rejects.toBeInstanceOf(ConsistencyUnavailableError);
						} else {
							const reason =
								!seal || fault === "deployment_id"
									? "deployment_mismatch"
									: fault === "source" || fault === "catalog"
										? "configuration_mismatch"
										: "anchor_corrupt";
							expect(await inspect).toEqual(refused(reason));
						}
						expect(injected).toBe(true);
						await client.query("ROLLBACK");
					}
				}
				await client.query("BEGIN");
				await client.query(`ALTER TABLE ${target} DISABLE TRIGGER ${trigger}`);
				const inventory = await plan.compose.inventoryPostgres(run);
				expect(inventory).toEqual({ state: "refused", refusal: refused("trigger_mismatch") });
				expect(Object.isFrozen(inventory)).toBe(true);
				await client.query("ROLLBACK");
			} finally {
				client.release(true);
			}
		});
	},
	30000,
);
