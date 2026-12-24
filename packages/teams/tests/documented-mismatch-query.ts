import { readFileSync } from "node:fs";

const BINARY = { postgres: 'COLLATE "C"', sqlite: "COLLATE BINARY" } as const;

/** The upgrade check in the teams guide, taken from the page so that the test runs what it shows. */
export function documentedMismatchQuery(dialect: keyof typeof BINARY): string {
	const page = readFileSync(new URL("../../../docs/site/teams/index.mdx", import.meta.url), "utf8");
	const queries = [...page.matchAll(/```sql\n([\s\S]*?)```/g)]
		.map((match) => match[1] ?? "")
		.filter((sql) => sql.startsWith("SELECT") && sql.includes(BINARY[dialect]));
	const [query] = queries;
	if (query === undefined || queries.length !== 1)
		throw new Error(`the teams guide has ${queries.length} ${dialect} checks`);
	return query;
}

/** The same check for `teamIdsGloballyUnique`, by the removal the guide describes. */
export function documentedGlobalMismatchQuery(dialect: keyof typeof BINARY): string {
	const query = documentedMismatchQuery(dialect)
		.replace(/m\.tenant_id(::text)?, /, "")
		.replace(/\n[^\n]*(\(m\.tenant_id::text\)|CAST\(m\.tenant_id AS TEXT\))[^\n]*/g, "")
		.replace(/ AND t\.tenant_id = m\.tenant_id( COLLATE NOCASE)?/g, "");
	if (query.includes("m.tenant_id")) throw new Error("the global check still names m.tenant_id");
	return query;
}
