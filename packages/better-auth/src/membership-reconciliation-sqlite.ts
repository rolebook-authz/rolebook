import { digest, one, requireFact, type Session } from "./membership-reconciliation-layout.js";

export async function sqliteLayout({ q, c, textColumns }: Session) {
	const files = await q("PRAGMA database_list", []);
	const main = files.find((row) => row.name === "main");
	requireFact(main?.file && files.every((row) => row.name === "main" || row.name === "temp"));
	for (const [setting, expected] of [
		["journal_mode", "wal"],
		["encoding", "UTF-8"],
		["synchronous", "2"],
		["foreign_keys", "1"],
		["query_only", "0"],
		["ignore_check_constraints", "0"],
		["defer_foreign_keys", "0"],
		["writable_schema", "0"],
		["busy_timeout", "0"],
	] as const) {
		requireFact(
			String(
				one(await q(`PRAGMA ${setting}`, []))[setting === "busy_timeout" ? "timeout" : setting],
			) === expected,
		);
	}
	requireFact(!(await q("SELECT 1 FROM temp.sqlite_schema LIMIT 1", [])).length);
	const scope = ["rblm_deployment_anchor", ...c.catalog.relations.map((r) => r.name)];
	const fields = textColumns(["type", "name", "tbl_name"], ["sql"]);
	const rows = await fields.query(
		`SELECT ${fields.sql} FROM main.sqlite_schema
 WHERE tbl_name COLLATE NOCASE IN (${scope.map(() => "?").join(",")})
 OR lower(name) GLOB 'rblm_rec_*' OR lower(tbl_name) GLOB 'rblm_rec_*'
 ORDER BY name COLLATE BINARY,type LIMIT 8193`,
		scope,
	);
	requireFact(rows.length <= 8192);
	return digest(
		"sqlite",
		rows.map((r) => JSON.stringify([r.type, r.name, r.tbl_name, r.sql])),
	);
}
