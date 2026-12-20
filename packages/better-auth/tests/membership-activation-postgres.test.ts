import { expect, test } from "bun:test";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import pg from "pg";
import { createMembershipActivator, verifyActivation } from "../src/membership-activation.js";
import { captureBinding } from "../src/membership-binding-config.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import { createMembershipAdmitter } from "../src/membership-reconciliation.js";
import {
	membership,
	options,
	postgres,
	single,
	sources,
} from "./membership-enrollment-fixtures.js";
import { createScratchDatabase, SETUP_CAPS } from "./pg-setup.js";

for (const tenancy of [single, membership]) {
	test.skipIf(!SETUP_CAPS.createdb || !process.env.ROLEBOOK_POSTGRES_LEGACY_ROLE_URL)(
		`PostgreSQL activation, restricted admission and protected grant drift, ${tenancy.mode}`,
		async () => {
			const scratch = await createScratchDatabase(
				`activate_${crypto.randomUUID().replaceAll("-", "")}`,
			);
			const opts = { options: "-c search_path=rolebook,pg_catalog" };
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
				const owner = createMembershipActivator(config, postgres, false, role);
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
					await verifyActivation(
						c,
						first.seal,
						async (sql, values) => (await probe.query(sql, [...values])).rows,
					);
					await probe.query("ROLLBACK");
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
