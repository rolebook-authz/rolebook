import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { applyPostgresMigrations } from "../src/migrate.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createProtectedWriteMigrations } from "../src/protected-write-migrations.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
suite("protected journal relation admission", () => {
	const schema = `journal_shape_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({ connectionString: postgresTestUrl, options: `-c search_path=${schema}` });
	const executor = createPgExecutor(pool);
	const migrate = (prefix: string) =>
		applyPostgresMigrations(executor, createProtectedWriteMigrations({ tablePrefix: prefix }), {
			attempts: 1,
		});
	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
	});
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	test("rejects inherited quarantine child payload trigger before reporting valid migration", async () => {
		await migrate("child_probe");
		await executor.query(`CREATE TABLE child_payload () INHERITS (child_probe_dead_v1)`);
		await executor.query(
			`CREATE FUNCTION child_effect() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE child_probe_outbox_v1 SET payload='{"changed":true}'::jsonb WHERE environment_id=NEW.environment_id AND event_id=NEW.event_id; RETURN NEW; END $$`,
		);
		await executor.query(
			`CREATE TRIGGER child_effect BEFORE UPDATE ON child_payload FOR EACH ROW EXECUTE FUNCTION child_effect()`,
		);
		await executor.query(
			`INSERT INTO child_probe_receipt_v1 VALUES ('env','tenant','user','actor','key','op','digest','receipt','{}','{}',clock_timestamp())`,
		);
		await executor.query(
			`INSERT INTO child_probe_outbox_v1(environment_id,event_id,receipt_id,kind,payload,claim_generation) VALUES ('env','event','receipt','audit','{"original":true}',2)`,
		);
		await executor.query(
			`INSERT INTO child_payload VALUES ('env','event',2,'reason',clock_timestamp(),NULL)`,
		);
		await expect(migrate("child_probe")).rejects.toThrow("journal relation");
		expect((await executor.query(`SELECT payload FROM ONLY child_probe_outbox_v1`)).rows).toEqual([
			{ payload: { original: true } },
		]);
	});
	test("rejects direct outbox payload trigger before reporting valid migration", async () => {
		await migrate("direct_probe");
		await executor.query(
			`CREATE FUNCTION direct_effect() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.payload='{"changed":true}'::jsonb; RETURN NEW; END $$`,
		);
		await executor.query(
			`CREATE TRIGGER direct_effect BEFORE UPDATE ON direct_probe_outbox_v1 FOR EACH ROW EXECUTE FUNCTION direct_effect()`,
		);
		await expect(migrate("direct_probe")).rejects.toThrow("journal relation");
	});

	for (const suffix of ["receipt_v1", "outbox_v1", "dead_v1", "actions_v1"]) {
		for (const mode of ["child", "parent", "rls", "rule", "trigger", "unlogged"]) {
			test(`rejects ${mode} on ${suffix}`, async () => {
				const prefix = `s_${suffix}_${mode}`;
				const table = `${prefix}_${suffix}`;
				await migrate(prefix);
				if (mode === "child")
					await executor.query(`CREATE TABLE ${prefix}_child () INHERITS (${table})`);
				if (mode === "parent") {
					await executor.query(`CREATE TABLE ${prefix}_parent (LIKE ${table})`);
					await executor.query(`ALTER TABLE ${table} INHERIT ${prefix}_parent`);
				}
				if (mode === "rls") await executor.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
				if (mode === "rule")
					await executor.query(
						`CREATE RULE ${prefix}_rule AS ON UPDATE TO ${table} DO ALSO SELECT 1`,
					);
				if (mode === "trigger") {
					await executor.query(
						`CREATE FUNCTION ${prefix}_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
					);
					await executor.query(
						`CREATE TRIGGER ${prefix}_trigger BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${prefix}_fn()`,
					);
				}
				if (mode === "unlogged") {
					// PostgreSQL requires FK dependents to be unlogged before their referenced table.
					for (const related of ["actions_v1", "dead_v1", "outbox_v1", "receipt_v1"])
						await executor.query(`ALTER TABLE ${prefix}_${related} SET UNLOGGED`);
				}
				await expect(migrate(prefix)).rejects.toThrow("journal relation");
			});
		}
		for (const kind of ["view", "partitioned"]) {
			test(`rejects ${kind} ${suffix} before shape DDL`, async () => {
				const prefix = `k_${suffix}_${kind}`,
					table = `${prefix}_${suffix}`;
				if (kind === "view")
					await executor.query(`CREATE VIEW ${table} AS SELECT 'env'::text AS environment_id`);
				else
					await executor.query(
						`CREATE TABLE ${table} (environment_id text) PARTITION BY LIST(environment_id)`,
					);
				await expect(migrate(prefix)).rejects.toThrow("journal relation");
			});
		}
	}
	test("fresh and repeat valid migrations remain supported", async () => {
		await migrate("valid");
		await migrate("valid");
	});
});
