import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { emitSqliteSchema } from "../src/index.js";
test("schema output covers external tables and the application revision", () => {
	const resource = {
		resourceType: "doc",
		table: "docs",
		tenantColumn: "tenant",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "doc",
		hierarchyControl: { prefix: "tree" },
		governance: { tablePrefix: "gov" },
		delegation: { tablePrefix: "cap" },
	};
	const storage = {
		resources: [resource],
		policyStoreTablePrefix: "policy",
		journalPrefixes: ["journal"],
	};
	for (const format of ["drizzle", "prisma"] as const) {
		const output = emitSqliteSchema(format, storage);
		expect(output).toBe(emitSqliteSchema(format, storage));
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
		if (format === "prisma") {
			const db = new Database(":memory:");
			try {
				db.exec("CREATE TABLE docs(tenant TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL)");
				db.exec(output);
				const catalog = db
					.query("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
					.all() as { name: string }[];
				expect(JSON.parse(header.match(/external: (\[.*\])/)?.[1] ?? "")).toEqual(
					catalog.map((row) => row.name),
				);
			} finally {
				db.close();
			}
		} else
			expect(output).toContain(
				'sqliteView("docs", { revision: integer("rolebook_sharing_revision") }).existing()',
			);
		expect(output).toContain("rolebook_sharing_revision");
		expect(output).not.toMatch(/CREATE TRIGGER[^;]* ON (?:["\w]+\.)?"docs"/i);
	}
	const minimal = emitSqliteSchema("prisma", {
		resources: [{ ...resource, governance: undefined } as never],
	});
	expect(minimal.split("\n")[0]).not.toContain("gov_");
});
