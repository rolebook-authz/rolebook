import { expect, test } from "bun:test";
import { Client } from "pg";
import { emitPostgresSchema } from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";
test("schema output covers external tables and the application revision", () => {
	const resource = {
		resourceType: "doc",
		table: "public.docs",
		tenantColumn: "tenant",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "doc",
		hierarchyControl: { schema: "public", prefix: "tree" },
		governance: { tablePrefix: "gov" },
		delegation: { tablePrefix: "cap" },
	};
	const storage = {
		expectedSchema: "public",
		resources: [resource],
		policyStoreTablePrefix: "policy",
		journalPrefixes: ["journal"],
	};
	for (const format of ["drizzle", "prisma"] as const) {
		const output = emitPostgresSchema(format, storage);
		expect(output).toBe(emitPostgresSchema(format, storage));
		const header = output.slice(0, output.indexOf("\n"));
		for (const name of [
			"docs",
			"doc_rolebook_owner",
			"tree_",
			"policy_",
			"gov_",
			"cap_",
			"journal_receipt_v1",
		])
			expect(header).toContain(name);
		expect(output).toContain("rolebook_sharing_revision");
		expect(output).not.toMatch(/CREATE TRIGGER[^;]* ON (?:["\w]+\.)?"docs"/i);
	}
	const minimal = emitPostgresSchema("prisma", {
		expectedSchema: "public",
		resources: [{ ...resource, governance: undefined } as never],
	});
	expect(minimal.split("\n")[0]).not.toContain("gov_");
});

test.skipIf(!postgresTestUrl)(
	"reviewed PostgreSQL snapshot and external table list describe the same fresh catalog",
	async () => {
		const schema = `rb_schema_${crypto.randomUUID().replaceAll("-", "")}`;
		const client = new Client({ connectionString: postgresTestUrl });
		await client.connect();
		try {
			await client.query(`CREATE SCHEMA "${schema}"`);
			await client.query(
				`CREATE TABLE "${schema}".docs(tenant text NOT NULL,id text NOT NULL,version text NOT NULL)`,
			);
			const resource = {
				resourceType: "doc",
				table: [schema, "docs"],
				tenantColumn: "tenant",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "doc",
			};
			const output = emitPostgresSchema("prisma", {
				expectedSchema: schema,
				resources: [resource],
				journalPrefixes: ["guard"],
				policyStoreTablePrefix: "policy",
			});
			await client.query(output);
			const catalog = await client.query(
				"SELECT schemaname||'.'||tablename AS name FROM pg_tables WHERE schemaname=$1",
				[schema],
			);
			expect(
				JSON.parse(output.slice(0, output.indexOf("\n")).match(/external: (\[.*\])/)?.[1] ?? ""),
			).toEqual(catalog.rows.map((r) => r.name).sort());
		} finally {
			await client.query("ROLLBACK");
			await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
			await client.end();
		}
	},
);
