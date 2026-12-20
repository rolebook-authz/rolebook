import { expect, test } from "bun:test";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import pg from "pg";
import { createMembershipActivator } from "../src/membership-activation.js";
import type { BindingPgPool } from "../src/membership-binding.js";
import {
	options,
	postgres,
	single,
	sources,
	sqlite,
	sqliteWorld,
} from "./membership-enrollment-fixtures.js";
import { createScratchDatabase, SETUP_CAPS } from "./pg-setup.js";

const mismatch = { epoch: "other", count: "0", witness: "bad", layout: "bad" };
const names = ["rblm_rec_lifecycle", "rblm_rec_operation"];
test("SQLite installs hold history and operation reservations atomically", async () => {
	const w = await sqliteWorld(single);
	try {
		const owner = createMembershipActivator(w.config, sqlite);
		const installed = () =>
			w.observer
				.query("SELECT name FROM sqlite_schema WHERE name IN (?,?) ORDER BY name")
				.all(...names);
		expect((await owner.activate(w.db, "deploy", mismatch)).status).toBe("refused");
		expect(installed()).toEqual([]);
		expect((await owner.activate(w.db, "deploy")).status).toBe("activated");
		expect(installed()).toEqual(names.map((name) => ({ name })));
		w.db.exec("DROP TRIGGER rblm_rec_operation_no_replace");
		expect((await owner.activate(w.db, "deploy")).status).toBe("refused");
	} finally {
		w.close();
	}
});
test.skipIf(!SETUP_CAPS.createdb)(
	"PostgreSQL installs hold history and operation reservations atomically",
	async () => {
		const scratch = await createScratchDatabase(
			`lifecycle_${crypto.randomUUID().replaceAll("-", "")}`,
		);
		const pool = new pg.Pool({
			connectionString: scratch.url,
			options: "-c search_path=rolebook,pg_catalog",
		});
		try {
			const config = options(true, single);
			await pool.query(`CREATE SCHEMA app;CREATE SCHEMA rolebook;CREATE SCHEMA res;CREATE SCHEMA ctl;CREATE SCHEMA rolebook_membership;${sources(true, false)};
 CREATE TABLE res.f00s(tenant_id text NOT NULL,id text NOT NULL,version text NOT NULL,PRIMARY KEY(tenant_id,id))`);
			for (const d of Object.values(config.catalog.descriptors))
				await applyPostgresMigrations(
					createPgExecutor(pool),
					createResourceSharingMigrations(d as never),
					{ attempts: 1 },
				);
			const owner = createMembershipActivator(config, postgres);
			const db = pool as unknown as BindingPgPool;
			const installed = async () =>
				(
					await pool.query(
						"SELECT tablename AS name FROM pg_catalog.pg_tables WHERE schemaname='rolebook_reconciliation' AND tablename IN ($1,$2) ORDER BY tablename",
						names,
					)
				).rows;
			expect((await owner.activate(db, "deploy", mismatch)).status).toBe("refused");
			expect(await installed()).toEqual([]);
			expect((await owner.activate(db, "deploy")).status).toBe("activated");
			expect(await installed()).toEqual(names.map((name) => ({ name })));
			await pool.query("DROP TRIGGER rblm_rec_guard ON rolebook_reconciliation.rblm_rec_operation");
			expect((await owner.activate(db, "deploy")).status).toBe("refused");
		} finally {
			await pool.end();
			await scratch.drop();
		}
	},
	60000,
);
