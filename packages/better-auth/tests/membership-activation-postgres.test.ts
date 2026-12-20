import { expect, test } from "bun:test";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import pg from "pg";
import { verifyRuntimeAuthority } from "../src/membership-activation-grants.js";
import { createMembershipActivator, verifyActivation } from "../src/membership-activation.js";
import { captureBinding } from "../src/membership-binding-config.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import { session } from "../src/membership-reconciliation-layout.js";
import { postgresLayout } from "../src/membership-reconciliation-postgres.js";
import { createMembershipAdmitter } from "../src/membership-reconciliation.js";
import {
	membership,
	options,
	postgres,
	single,
	sources,
} from "./membership-enrollment-fixtures.js";
import { createScratchDatabase, SETUP_CAPS, SETUP_URL } from "./pg-setup.js";

for (const tenancy of [single, membership]) {
	test.skipIf(!SETUP_CAPS.createdb || !process.env.ROLEBOOK_POSTGRES_LEGACY_ROLE_URL)(
		`PostgreSQL activation, restricted admission and protected grant drift, ${tenancy.mode}`,
		async () => {
			const scratch = await createScratchDatabase(
				`activate_${crypto.randomUUID().replaceAll("-", "")}`,
			);
			const opts = { options: "-c search_path=rolebook,pg_catalog,app" };
			const pool = new pg.Pool({ ...opts, connectionString: scratch.url });
			const url = new URL(process.env.ROLEBOOK_POSTGRES_LEGACY_ROLE_URL as string);
			url.pathname = new URL(scratch.url).pathname;
			const runtime = new pg.Pool({ ...opts, connectionString: url.toString() });
			const role = "rolebook_legacy_writer";
			try {
				const config = options(true, tenancy);
				await pool.query(`CREATE SCHEMA app;CREATE SCHEMA rolebook;CREATE SCHEMA res;CREATE SCHEMA ctl;CREATE SCHEMA rolebook_membership;${sources(true, tenancy === membership)};
 CREATE TABLE res.f00s(tenant_id text NOT NULL,id text NOT NULL,version text NOT NULL,PRIMARY KEY(tenant_id,id));
 INSERT INTO app."user" VALUES ('a','A',false);
 ${tenancy === membership ? "INSERT INTO app.member VALUES ('t','a','m','');" : ""}`);
				for (const d of Object.values(config.catalog.descriptors))
					await applyPostgresMigrations(
						createPgExecutor(pool),
						createResourceSharingMigrations(d as never),
						{ attempts: 1 },
					);
				await pool.query(`GRANT USAGE ON SCHEMA app,rolebook,res,ctl TO ${role};
 GRANT SELECT,UPDATE ON ALL TABLES IN SCHEMA app TO ${role};
 GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA rolebook,res,ctl TO ${role};`);
				const owner = createMembershipActivator(config, postgres, tenancy === single, role);
				const db = pool as unknown as BindingPgPool;
				const app = runtime as unknown as BindingPgPool;
				const badRole = createMembershipActivator(
					config,
					postgres,
					false,
					`missing_role_${crypto.randomUUID().replaceAll("-", "")}`,
				);
				expect((await badRole.activate(db, "deploy")).status).toBe("refused");
				expect((await pool.query("SELECT to_regclass('app.rb_binding') AS id")).rows).toEqual([
					{ id: null },
				]);
				await pool.query(`ALTER DEFAULT PRIVILEGES GRANT CREATE ON SCHEMAS TO ${role}`);
				expect(await owner.activate(db, "deploy")).toEqual({
					status: "refused",
					reason: "privilege_missing",
				});
				await pool.query(`ALTER DEFAULT PRIVILEGES REVOKE CREATE ON SCHEMAS FROM ${role}`);
				await pool.query(`GRANT CREATE ON SCHEMA rolebook_membership TO PUBLIC`);
				expect((await owner.activate(db, "deploy")).status).toBe("refused");
				await pool.query("REVOKE CREATE ON SCHEMA rolebook_membership FROM PUBLIC");
				const unauthorized = { status: "refused", reason: "privilege_missing" } as const;
				expect(
					await createMembershipActivator(
						config,
						postgres,
						tenancy === single,
						"pg_monitor",
					).activate(db, "deploy"),
				).toEqual(unauthorized);
				for (const [schema, grantee] of [
					["app", role],
					["rolebook", "PUBLIC"],
					["ctl", role],
					["res", role],
				]) {
					await pool.query(`GRANT CREATE ON SCHEMA ${schema} TO ${grantee}`);
					expect(await owner.activate(db, "deploy")).toEqual(unauthorized);
					await pool.query(`REVOKE CREATE ON SCHEMA ${schema} FROM ${grantee}`);
				}
				await pool.query(`GRANT USAGE ON SCHEMA app TO ${role} WITH GRANT OPTION`);
				expect(await owner.activate(db, "deploy")).toEqual(unauthorized);
				await pool.query(`REVOKE GRANT OPTION FOR USAGE ON SCHEMA app FROM ${role};
 CREATE SCHEMA unrelated; GRANT CREATE ON SCHEMA unrelated TO ${role}`);
				const attempts = await Promise.all([
					owner.activate(db, "deploy"),
					owner.activate(db, "deploy"),
				]);
				expect(attempts.map((result) => result.status).sort()).toEqual([
					"activated",
					"already_activated",
				]);
				const first = attempts.find((result) => result.status === "activated");
				if (!first) throw Error("missing activation result");
				expect(first.status).toBe("activated");
				if (first.status === "refused") throw Error(first.reason);
				expect((await owner.activate(app, "deploy")).status).toBe("refused");
				expect((await owner.activate(db, "deploy")).status).toBe("already_activated");
				const c = captureBinding(config, postgres);
				await pool.query(
					`INSERT INTO app."user" VALUES ('b','B',false);${tenancy === membership ? "INSERT INTO app.member VALUES ('t','b','n','');" : ""}`,
				);
				expect(
					(
						await createMembershipAdmitter(c, first.seal, app, {}).admit({
							tenantId: tenancy === membership ? "t" : "workspace",
							subjectId: "b",
						})
					).status,
				).toBe("admitted");
				if (tenancy === membership) {
					await pool.query("INSERT INTO app.member VALUES ('new-tenant','b','new-tenure','')");
					expect(
						await createMembershipAdmitter(c, first.seal, app, {}).admit({
							tenantId: "new-tenant",
							subjectId: "b",
						}),
					).toMatchObject({ status: "admitted", generation: 2n });
					expect(
						(
							await runtime.query(
								"SELECT revision::text AS n FROM rolebook_reconciliation.rblm_rec_tenant_counter WHERE tenant_id='new-tenant'",
							)
						).rows,
					).toEqual([{ n: "1" }]);
				}
				await pool.query(
					"CREATE TABLE app.unrelated(id int); GRANT SELECT ON app.unrelated TO rolebook_query_reader",
				);
				expect((await owner.activate(db, "deploy")).status).toBe("already_activated");
				const probe = await runtime.connect();
				try {
					await probe.query("BEGIN READ ONLY");
					const path = async () => (await probe.query("SHOW search_path")).rows[0].search_path;
					const original = await path();
					let markerPath: string | undefined;
					await verifyActivation(c, first.seal, async (sql, values) => {
						if (
							sql.startsWith("SELECT singleton,format_version,") &&
							sql.includes("rblm_rec_arming")
						)
							markerPath = await path();
						return (await probe.query(sql, [...values])).rows;
					});
					expect(markerPath).toBe("pg_catalog, pg_temp");
					expect(await path()).toBe(original);
					await probe.query("ROLLBACK");
					// These rows all target a fresh key. Require the admission guard's
					// exception, not an incidental duplicate, CHECK or FK violation.
					const table = tenancy === membership;
					const tenant = table ? "'t'" : "'workspace'";
					const tenure = table ? "'new-tenure'" : "NULL";
					const account = table ? "'new-account'" : "NULL";
					const op = "'admit_' || repeat('a',64)";
					const binding = (
						generation: number,
						state: string,
						deployment = "'dep'",
						user = account,
						scope = tenant,
						mode = tenancy.mode,
					) =>
						`INSERT INTO app.rb_binding (deployment_id,tenant_id,subject_type,subject_id,mode,generation,state,membership_incarnation,user_incarnation)
 VALUES (${deployment},${scope},'user','fresh','${mode}',${generation},'${state}',${tenure},${user})`;
					const history = (
						generation: number,
						phase: string,
						actor: string,
						actorGeneration: number,
						operation = op,
					) =>
						`INSERT INTO rolebook_reconciliation.rblm_rec_history VALUES
 (${tenant},'fresh',${generation},'${phase}',${tenure},${account},${operation},repeat('a',64),'${actor}',${actorGeneration},'now')`;
					for (const statement of [
						binding(1, "active"),
						binding(3, "active"),
						binding(2, "retired"),
						binding(2, "active", "'wrong'"),
						binding(2, "active", "'dep'", table ? "NULL" : "'extra'"),
						binding(2, "active", "'dep'", account, tenant, table ? "single" : "membership-table"),
						...(!table ? [binding(2, "active", "'dep'", account, "'wrong'")] : []),
						`INSERT INTO rolebook_reconciliation.rblm_rec_account_head VALUES ('fresh',${account},NULL,'active',1)`,
						`INSERT INTO rolebook_reconciliation.rblm_rec_account_head VALUES ('fresh',${account},'next','frozen',0)`,
						`INSERT INTO rolebook_reconciliation.rblm_rec_account_head VALUES ('fresh',${table ? "NULL" : "'extra'"},NULL,'active',0)`,
						history(1, "admit", "source", 1),
						history(2, "retire", "source", 1),
						history(2, "admit", "offline", 1),
						history(2, "admit", "source", 2),
						history(2, "admit", "source", 1, "'initial'"),
						...(table
							? [
									"INSERT INTO rolebook_reconciliation.rblm_rec_tenant_counter VALUES ('fresh',1)",
									"INSERT INTO rolebook_reconciliation.rblm_rec_tenant_counter VALUES (repeat('t',129),0)",
									"INSERT INTO rolebook_reconciliation.rblm_rec_account_head VALUES ('fresh',repeat('x',4097),NULL,'active',0)",
									`INSERT INTO rolebook_reconciliation.rblm_rec_tenure_claim VALUES ('t','fresh',repeat('a',64),'x',3,${op})`,
									"INSERT INTO rolebook_reconciliation.rblm_rec_account_claim VALUES ('fresh',repeat('a',64),'x','initial')",
								]
							: []),
					])
						await expect(probe.query(statement)).rejects.toMatchObject({
							code: "P0001",
							message: "immutable reconciliation record",
						});
					for (const statement of [
						"UPDATE app.rb_binding SET state='retired'",
						"UPDATE app.rb_binding SET generation=generation+1",
						"UPDATE rolebook_reconciliation.rblm_rec_account_head SET state='frozen',proposed_u='x',revision=revision+1",
						"UPDATE rolebook_reconciliation.rblm_rec_account_head SET current_u='x',revision=revision+1",
						"UPDATE app.rb_deployment SET status='pending'",
						"UPDATE app.rb_family SET status='pending'",
					])
						await expect(probe.query(statement)).rejects.toMatchObject({ code: "42501" });
					expect(
						(
							await probe.query(`SELECT has_table_privilege('rolebook_reconciliation.rblm_rec_arming','INSERT,UPDATE,DELETE,TRUNCATE') AS marker,
 has_table_privilege('rolebook_reconciliation.rblm_rec_lifecycle','INSERT') AS lifecycle,
 has_table_privilege('rolebook_reconciliation.rblm_rec_operation','INSERT,UPDATE,DELETE,SELECT') AS operation,
 has_table_privilege('rolebook_reconciliation.rblm_rec_action','INSERT') AS action,
 has_column_privilege('rolebook_reconciliation.rblm_rec_invitation','settlement','UPDATE') AS settle`)
						).rows,
					).toEqual([
						{ marker: false, lifecycle: false, operation: false, action: true, settle: true },
					]);
				} finally {
					probe.release();
				}
				const alteration = await pool.connect();
				try {
					for (const change of [
						"DROP TRIGGER rblm_rec_admission ON app.rb_binding",
						"ALTER TABLE rolebook_reconciliation.rblm_rec_history DISABLE TRIGGER rblm_rec_admission",
						`GRANT CREATE ON SCHEMA rolebook TO ${role}`,
						"ALTER DEFAULT PRIVILEGES GRANT CREATE ON SCHEMAS TO PUBLIC",
					]) {
						await alteration.query("BEGIN");
						await alteration.query(change);
						// No digest comparison here: a missing guard must never be sealable.
						const scope = session(
							c,
							async (sql, values) => (await alteration.query(sql, [...values])).rows,
						);
						await expect(postgresLayout(scope, "inspection")).rejects.toThrow();
						await expect(
							verifyActivation(
								c,
								first.seal,
								async (sql, values) => (await alteration.query(sql, [...values])).rows,
							),
						).rejects.toThrow();
						await alteration.query("ROLLBACK");
					}
					await alteration.query("BEGIN");
					await alteration.query("GRANT UPDATE (state) ON app.rb_binding TO PUBLIC");
					await expect(
						verifyActivation(
							c,
							first.seal,
							async (sql, values) => (await alteration.query(sql, [...values])).rows,
						),
					).rejects.toThrow();
					await alteration.query("ROLLBACK");
					await alteration.query("BEGIN");
					await alteration.query(
						"ALTER TABLE rolebook_reconciliation.rblm_rec_operation ADD COLUMN extra text",
					);
					await expect(
						verifyActivation(
							c,
							first.seal,
							async (sql, values) => (await alteration.query(sql, [...values])).rows,
						),
					).rejects.toThrow();
				} finally {
					await alteration.query("ROLLBACK");
					alteration.release();
				}
				await pool.query('GRANT SELECT ON app."user" TO rolebook_query_reader');
				expect((await owner.activate(db, "deploy")).status).toBe("refused");
				const client = await runtime.connect();
				try {
					await client.query("BEGIN READ ONLY");
					await expect(
						verifyActivation(
							c,
							first.seal,
							async (sql, values) => (await client.query(sql, [...values])).rows,
						),
					).rejects.toThrow();
					await client.query("ROLLBACK");
				} finally {
					client.release();
				}
			} finally {
				await runtime.end();
				await pool.end();
				await scratch.drop();
			}
		},
		30000,
	);
}

// No role or membership escapes this transaction, even if a probe fails.
test.skipIf(!SETUP_CAPS.createdb || !SETUP_CAPS.createrole)(
	"marker reader role drift without ACL changes",
	async () => {
		const stamp = crypto.randomUUID().replaceAll("-", "");
		const scratch = await createScratchDatabase(`authority_${stamp}`);
		const url = new URL(SETUP_URL as string);
		url.pathname = new URL(scratch.url).pathname;
		const client = new pg.Client({ connectionString: url.toString() });
		try {
			await client.connect();
			const reader = `reader_${stamp}`,
				group = `group_${stamp}`;
			await client.query(`BEGIN;
 CREATE SCHEMA rolebook_reconciliation;
 CREATE TABLE rolebook_reconciliation.rblm_rec_arming(id int);
 CREATE ROLE ${reader}; CREATE ROLE ${group};
 GRANT SELECT ON rolebook_reconciliation.rblm_rec_arming TO ${reader};
 SAVEPOINT baseline`);
			const s = session(
				captureBinding(options(true, membership), postgres),
				async (sql, values) => (await client.query(sql, [...values])).rows,
			);
			await verifyRuntimeAuthority(s);
			// Ownership alone is enough. The reader has no explicit membership.
			await client.query(`GRANT ${reader} TO CURRENT_USER WITH SET TRUE;
 ALTER DATABASE authority_${stamp} OWNER TO ${reader}`);
			await expect(verifyRuntimeAuthority(s)).rejects.toThrow("authorization_required");
			await client.query("ROLLBACK TO baseline");
			await verifyRuntimeAuthority(s);
			await client.query(`GRANT ${group} TO ${reader}`);
			await expect(verifyRuntimeAuthority(s)).rejects.toThrow("authorization_required");
			await client.query(`ROLLBACK TO baseline; ALTER ROLE ${reader} CREATEDB`);
			await expect(verifyRuntimeAuthority(s)).rejects.toThrow("authorization_required");
		} finally {
			await client.end();
			await scratch.drop();
		}
	},
);
