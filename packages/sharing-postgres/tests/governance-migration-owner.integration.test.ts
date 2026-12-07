import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { trustedResource } from "@rolebook/core";
import { Pool } from "pg";
import {
	applyPostgresGovernanceMigrations,
	PostgresGovernanceSchemaError,
	postgresGovernanceTableNames,
} from "../src/governance-migrations.js";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createResourceSharingMigrations,
	PostgresMigrationError,
	quoteIdentifier,
	withSerializableRetry,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

function descriptor(schema: string, governed: boolean): PostgresResourceDescriptor {
	return {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) =>
			trustedResource({ type: "project", id: String(row.id) }, [], {
				visibility: String(row.visibility),
			}),
		...(governed ? { governance: { tablePrefix: "g" } } : {}),
	};
}

function causes(error: unknown): unknown[] {
	const found: unknown[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		found.push(current);
		current = current.cause;
	}
	return found;
}

suite("postgres sharing schema owner governance registration", () => {
	test("sharing schema owner admits, retries, creates, and rejects governance relations", async () => {
		const url = postgresTestUrl;
		if (!url) throw new Error("postgres suite ran without a url");
		const schema = `o${randomUUID().replaceAll("-", "").slice(0, 16)}`;
		const names = postgresGovernanceTableNames("g");
		const plain = createResourceSharingMigrations(descriptor(schema, false));
		const governedSteps = createResourceSharingMigrations(descriptor(schema, true));
		expect(governedSteps.slice(0, -1)).toEqual([...plain]);
		expect(governedSteps.at(-1)?.name.endsWith(":governance")).toBe(true);
		expect(typeof governedSteps.at(-1)?.apply).toBe("function");
		expect(governedSteps.at(-1)?.sql.startsWith("--")).toBe(true);
		for (const step of plain) expect(step.apply).toBeUndefined();

		const pool = new Pool({
			connectionString: url,
			max: 2,
			options: `-c search_path=${schema}`,
		});
		const executor = createPgExecutor(pool);
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(
				`CREATE TABLE ${quoteIdentifier([schema, "project"])} (
				workspace_id text NOT NULL,
				id text NOT NULL,
				version text NOT NULL,
				visibility text NOT NULL,
				PRIMARY KEY (workspace_id, id)
			)`,
			);
			await withSerializableRetry(executor, (tx) =>
				applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "g" }),
			);
			await applyPostgresMigrations(executor, governedSteps);
			await applyPostgresMigrations(executor, governedSteps);
			for (const name of [names.approval, names.consent, names.outcome, names.request]) {
				await executor.query(`DROP TABLE ${quoteIdentifier([schema, name])} CASCADE`);
			}
			await applyPostgresMigrations(executor, governedSteps);
			const relation = (
				await executor.query("SELECT to_regclass($1::text) AS relation", [
					`${schema}.${names.request}`,
				])
			).rows[0]?.relation;
			expect(relation).toBeTruthy();
			const receipt = (
				await executor.query(
					"SELECT indexdef FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND indexname = $2",
					[schema, names.outcomeOneReceipt],
				)
			).rows[0]?.indexdef;
			expect(String(receipt)).toContain("UNIQUE");
			expect(String(receipt)).toContain("WHERE (kind = 'receipt'::text)");
			await executor.query(
				`ALTER TABLE ${quoteIdentifier([schema, names.request])} ADD COLUMN note text`,
			);
			let failed: unknown;
			try {
				await applyPostgresMigrations(executor, governedSteps);
				failed = undefined;
			} catch (error) {
				failed = error;
			}
			expect(failed).toBeInstanceOf(PostgresMigrationError);
			expect(causes(failed).some((item) => item instanceof PostgresGovernanceSchemaError)).toBe(
				true,
			);
			const note = Number(
				(
					await executor.query(
						"SELECT count(*)::int AS n FROM pg_catalog.pg_attribute WHERE attrelid = $1::regclass AND attname = 'note' AND NOT attisdropped",
						[`${schema}.${names.request}`],
					)
				).rows[0]?.n,
			);
			expect(note).toBe(1);
			const owner = (
				await executor.query("SELECT to_regclass($1::text) AS relation", [
					`${schema}.project_rolebook_owner`,
				])
			).rows[0]?.relation;
			expect(owner).toBeTruthy();
		} finally {
			try {
				await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
			} finally {
				await pool.end();
			}
		}
	});
});
