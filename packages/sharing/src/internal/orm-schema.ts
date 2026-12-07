interface MigrationResource {
	readonly table: string | readonly string[];
	readonly resourceType: string;
	readonly sharingTablePrefix: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly resourceVersionColumn: string;
	readonly sharingRevisionColumn?: string;
}
interface Storage<D> {
	readonly resources: readonly D[];
	readonly policyStoreTablePrefix?: string;
	readonly journalPrefixes?: readonly string[];
}
type Step = { readonly name: string; readonly sql: string };

/** Read only the closed DDL grammar emitted by the dialect's own migration generators. */
export function ormSchema<D extends MigrationResource>(
	format: "drizzle" | "prisma",
	storage: Storage<D>,
	schema: string | undefined,
	resourceSteps: (resource: D) => readonly Step[],
	policySteps: (options: { tablePrefix: string }) => readonly Step[],
	journalSteps: (options: { tablePrefix: string }) => readonly Step[],
) {
	if (
		!["drizzle", "prisma"].includes(format) ||
		!Array.isArray(storage.resources) ||
		!storage.resources.length
	)
		throw new TypeError("Expected an ORM format and resource descriptors");
	const checkName = (value: unknown) => {
		if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(value))
			throw new TypeError("Invalid storage identifier");
		return value;
	};
	if (schema !== undefined) checkName(schema);
	const relations = new Set<string>();
	const qualify = (name: string) => (schema && !name.includes(".") ? `${schema}.${name}` : name);
	const steps: Step[] = [];
	if (storage.policyStoreTablePrefix !== undefined)
		steps.push(...policySteps({ tablePrefix: checkName(storage.policyStoreTablePrefix) }));
	const stubs: string[] = [];
	const prefixes = new Set<string>();
	for (const resource of storage.resources) {
		const parts = typeof resource.table === "string" ? resource.table.split(".") : resource.table;
		const table = qualify(parts.map(checkName).join("."));
		const columns = [
			resource.tenantColumn,
			resource.idColumn,
			resource.resourceVersionColumn,
			resource.sharingRevisionColumn ?? "rolebook_sharing_revision",
		];
		if (
			relations.has(table) ||
			prefixes.has(resource.sharingTablePrefix) ||
			new Set(columns.map((c) => checkName(c).toLowerCase())).size !== columns.length
		)
			throw new TypeError("Ambiguous resource descriptor");
		if (parts.length > (schema ? 2 : 1) || !parts.length)
			throw new TypeError("Invalid resource table");
		if (format === "drizzle") {
			const namespace = parts.length === 2 ? parts[0] : schema;
			const view = !namespace
				? "sqliteView"
				: namespace === "public"
					? "pgView"
					: `pgSchema("${namespace}").view`;
			const revision = resource.sharingRevisionColumn ?? "rolebook_sharing_revision";
			const column = schema
				? `bigint("${revision}", { mode: "bigint" })`
				: `integer("${revision}")`;
			stubs.push(
				`-- export const sharingRevision${stubs.length + 1} = ${view}("${parts.at(-1)}", { revision: ${column} }).existing();`,
			);
		}
		prefixes.add(resource.sharingTablePrefix);
		relations.add(table);
		steps.push(...resourceSteps(resource));
	}
	if (storage.journalPrefixes !== undefined && !Array.isArray(storage.journalPrefixes))
		throw new TypeError("Expected journal prefixes");
	for (const prefix of new Set(storage.journalPrefixes))
		steps.push(...journalSteps({ tablePrefix: checkName(prefix) }));

	for (const { sql } of steps) {
		for (const m of sql.matchAll(
			/\bCREATE TABLE (?:IF NOT EXISTS )?((?:"?\w+"?\.)?"?\w+"?)\s*\(/gi,
		)) {
			const name = (m[1] as string).replaceAll('"', "");
			relations.add(schema === undefined ? name.replace(/^main\./, "") : qualify(name));
		}
	}
	const tables = [...relations].sort();
	const names = [...new Set(tables.map((table) => table.slice(table.lastIndexOf(".") + 1)))].sort();
	const header =
		format === "prisma"
			? `-- prisma.config.ts: experimental: { externalTables: true }, tables: { external: ${JSON.stringify(tables)} }\n-- Use @@ignore on introspected Rolebook models to omit them from Prisma Client.`
			: `-- drizzle.config.ts: tablesFilter: ${JSON.stringify(names.map((name) => `!${name}`))}\n-- Keep the listed tables outside the schema glob supplied to drizzle-kit generate.`;
	const uniqueSteps = new Map(steps.map((step) => [step.sql, step]));
	return [
		header,
		...stubs,
		"-- These tables use owner-run migrations, including the sharing revision on application rows.",
		"-- Fresh-schema SQL for review. Apply through the Rolebook migration APIs for catalog validation.",
		...[...uniqueSteps.values()].map((step) => {
			const sql = step.sql.trim().replace(/;?$/, ";");
			return `-- ${step.name}\n${schema ? `BEGIN;\nSET LOCAL search_path TO "${schema}";\n${sql}\nCOMMIT;` : sql}`;
		}),
	]
		.join("\n\n")
		.concat("\n");
}
