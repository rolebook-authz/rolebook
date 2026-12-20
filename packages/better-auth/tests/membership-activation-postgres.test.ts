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
