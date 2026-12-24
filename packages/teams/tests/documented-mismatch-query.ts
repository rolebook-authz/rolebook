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
