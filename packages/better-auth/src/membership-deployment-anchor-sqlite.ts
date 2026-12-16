import type { AnchorSpec, LedgerTuple, Refusal } from "./membership-deployment-anchor-plan.js";
import type { AnchorInventory } from "./membership-deployment-anchor.js";
import {
	SQLITE_LOOKUP,
	sqliteLookup,
	readText,
	render,
	statementColumns,
	type Row,
} from "./membership-evidence.js";
import {
	integer,
	mainPragma,
	temporaryTriggerTargetsMain,
	type InspectionQuery as Query,
} from "./membership-inspection-sqlite-metadata.js";
import { quote } from "./tables.js";

const definition = (parent: string) => `CREATE TABLE main."rblm_deployment_anchor" (
  singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),
  format_version INTEGER NOT NULL CHECK (format_version = 1),
  deployment_id TEXT COLLATE BINARY NOT NULL CHECK (octet_length(deployment_id) > 0),
  ledger_schema TEXT COLLATE BINARY NOT NULL CHECK (ledger_schema = 'main'),
  deployment_table TEXT COLLATE BINARY NOT NULL CHECK (length(deployment_table) BETWEEN 1 AND 63),
  families_table TEXT COLLATE BINARY NOT NULL CHECK (length(families_table) BETWEEN 1 AND 63),
  bindings_table TEXT COLLATE BINARY NOT NULL CHECK (length(bindings_table) BETWEEN 1 AND 63),
  source TEXT COLLATE BINARY NOT NULL CHECK (json_valid(source) AND json_type(source) = 'object'),
  catalog TEXT COLLATE BINARY NOT NULL CHECK (json_valid(catalog) AND json_type(catalog) = 'object'),
  CHECK (deployment_table <> families_table COLLATE NOCASE AND deployment_table <> bindings_table COLLATE NOCASE AND families_table <> bindings_table COLLATE NOCASE),
  FOREIGN KEY (deployment_id) REFERENCES ${quote(parent)} (deployment_id) ON UPDATE RESTRICT ON DELETE RESTRICT
) STRICT, WITHOUT ROWID`;
const target = 'main."rblm_deployment_anchor"';
const index = "sqlite_autoindex_rblm_deployment_anchor_1";
const events = ["INSERT", "UPDATE", "DELETE"];
const vacant = Object.freeze({ state: "vacant" as const });
const present = Object.freeze({ state: "present" as const });
type Descriptor = Readonly<{ table: string }>;

function columns(rows: readonly Row[], names: readonly string[], anchor: boolean) {
	return (
		rows.length === names.length &&
		rows.every(
			(r, i) =>
				integer(r.cid) === i &&
				r.name === names[i] &&
				r.type === (anchor && i < 2 ? "INTEGER" : "TEXT") &&
				integer(r.notnull) === 1 &&
				r.dflt_value === null &&
				integer(r.hidden) === 0 &&
				integer(r.pk) === (i === 0 ? 1 : 0),
		)
	);
}

export function sqliteAnchor(s: AnchorSpec) {
	const sqliteVerified = new WeakMap<Query, Descriptor>();
	const ddl = definition(s.names[0]);
	const guards = s.triggers.map(
		(name, i) =>
			`CREATE TRIGGER main."${name}" BEFORE ${events[i]} ON "rblm_deployment_anchor" FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'immutable deployment anchor'); END`,
	);
	const insert = `INSERT INTO ${target} (singleton,format_version,${s.columns.join(",")}) VALUES (1,1,${s.values.map(() => SQLITE_LOOKUP).join(",")})`;
	const args = Object.freeze(s.values.map(sqliteLookup));
	const names = ["singleton", "format_version", ...s.columns];
	async function shadow(q: Query, name: string) {
		return (
			(
				await q(
					"SELECT 1 FROM temp.sqlite_schema WHERE name = ? COLLATE NOCASE AND type IN ('table','view') LIMIT 1",
					[name],
				)
			).length !== 0 || (await temporaryTriggerTargetsMain(q, name, 65536))
		);
	}
	async function objects(q: Query) {
		return q(
			`SELECT type,name,tbl_name,${render(statementColumns("sqlite", false))},CASE WHEN typeof(sql)='text' AND octet_length(sql)<=65536 THEN hex(CAST(sql AS BLOB)) END AS body FROM main.sqlite_schema WHERE
 (type <> 'trigger' AND name=?1 COLLATE NOCASE) OR (type='trigger' AND (tbl_name=?1 COLLATE NOCASE OR name COLLATE NOCASE IN (?2,?3,?4))) LIMIT 5`,
			[s.table, ...s.triggers],
		);
	}
	async function inventorySqlite(q: Query): Promise<AnchorInventory> {
		const result = await slot(q);
		return "reason" in result ? s.refused(result) : result;
	}
	async function slot(q: Query) {
		if (await shadow(q, s.table)) return s.refuse("resolution_mismatch");
		const rows = await objects(q);
		if (rows.length === 0) return vacant;
		if (!rows.some((r) => r.type === "table" && r.name === s.table && r.tbl_name === s.table))
			return s.refuse("name_conflict");
		return (await verifyGroup(q, true)) ?? present;
	}
	function stored(r: Row, sql: string) {
		if (!["41", "4100", "0041"].includes(r.rb_encoding as string)) s.fail();
		return readText(r, "sqlite", "identifier", "body") === sql.replace("main.", "");
	}
	async function verifySqlite(q: Query) {
		sqliteVerified.delete(q);
		const bad = await verifyGroup(q, true);
		if (bad) return bad;
		const token = Object.freeze({ table: s.table });
		sqliteVerified.set(q, token);
		return token;
	}
	async function verifyGroup(q: Query, sealed: boolean) {
		if (await shadow(q, s.table)) return s.refuse("resolution_mismatch");
		const rows = await objects(q);
		if (!rows.length) return s.refuse("anchor_missing");
		const table = rows.find(
			(r) => r.type === "table" && r.name === s.table && r.tbl_name === s.table,
		);
		if (!table) return s.refuse("name_conflict");
		const list = await mainPragma(q, "table_list", s.table);
		const t = list[0];
		if (
			list.length !== 1 ||
			!t ||
			t.schema !== "main" ||
			t.type !== "table" ||
			t.name !== s.table ||
			integer(t.strict) !== 1 ||
			integer(t.wr) !== 1 ||
			integer(t.ncol) !== 9 ||
			!columns(await mainPragma(q, "table_xinfo", s.table), names, true)
		)
			return s.refuse("relation_incompatible");
		const keys = await mainPragma(q, "foreign_key_list", s.table);
		const fk = keys[0];
		if (
			keys.length !== 1 ||
			!fk ||
			integer(fk.id) !== 0 ||
			integer(fk.seq) !== 0 ||
			fk.from !== "deployment_id" ||
			fk.to !== "deployment_id" ||
			fk.on_update !== "RESTRICT" ||
			fk.on_delete !== "RESTRICT" ||
			fk.match !== "NONE"
		)
			return s.refuse("relation_incompatible");
		if (fk.table !== s.names[0]) return s.refuse("ledger_mismatch");
		if (!stored(table, ddl)) return s.refuse("relation_incompatible");
		const indexes = await mainPragma(q, "index_list", s.table);
		const pk = indexes[0];
		if (
			indexes.length !== 1 ||
			!pk ||
			pk.name !== index ||
			pk.origin !== "pk" ||
			integer(pk.unique) !== 1 ||
			integer(pk.partial) !== 0 ||
			integer(pk.seq) !== 0
		)
			return s.refuse("relation_incompatible");
		const parts = await mainPragma(q, "index_xinfo", index);
		if (
			parts.length !== 9 ||
			!parts.every(
				(r, i) =>
					integer(r.seqno) === i &&
					integer(r.cid) === i &&
					r.name === names[i] &&
					integer(r.desc) === 0 &&
					r.coll === "BINARY" &&
					integer(r.key) === (i === 0 ? 1 : 0),
			)
		)
			return s.refuse("relation_incompatible");
		if (!sealed) return rows.length === 1 ? undefined : s.refuse("trigger_mismatch");
		if (
			rows.length !== 4 ||
			!guards.every((sql, i) =>
				rows.some(
					(r) =>
						r.type === "trigger" &&
						r.name === s.triggers[i] &&
						r.tbl_name === s.table &&
						stored(r, sql),
				),
			)
		)
			return s.refuse("trigger_mismatch");
	}
	async function ledgers(q: Query, expected: LedgerTuple): Promise<Refusal | undefined> {
		if (expected.length !== 3 || !s.names.every((name, i) => expected[i] === name)) s.fail();
		for (const name of s.names) {
			if (await shadow(q, name)) return s.refuse("resolution_mismatch");
			const list = await mainPragma(q, "table_list", name);
			const t = list[0];
			if (
				list.length !== 1 ||
				t?.name !== name ||
				t.schema !== "main" ||
				t.type !== "table" ||
				integer(t.strict) !== 1 ||
				integer(t.wr) !== 0
			)
				return s.refuse("ledger_mismatch");
			if (
				name === s.names[0] &&
				!columns(await mainPragma(q, "table_xinfo", name), s.header, false)
			)
				return s.refuse("ledger_mismatch");
			if (
				(
					await q(
						"SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? COLLATE NOCASE LIMIT 1",
						[name],
					)
				).length
			)
				return s.refuse("trigger_mismatch");
		}
	}
	async function header(q: Query) {
		return s.compare(
			"sqlite",
			await q(`SELECT ${s.projection("sqlite", false)} FROM ${s.qualified[0]} AS r LIMIT 2`, []),
			false,
		);
	}
	async function readSqlite(q: Query, anchor: Descriptor, expected: LedgerTuple) {
		const verified = sqliteVerified.get(q);
		if (!verified || !Object.is(anchor, verified)) s.fail();
		const bad = await ledgers(q, expected);
		if (bad) return bad;
		const seal = s.compare(
			"sqlite",
			await q(
				`SELECT singleton,format_version,typeof(singleton)='integer' AS rb_singleton_int,typeof(format_version)='integer' AS rb_version_int,${s.projection("sqlite", true)} FROM ${target} AS r LIMIT 2`,
				[],
			),
			true,
		);
		if (!seal.anchorMatches) return seal;
		const result = await header(q);
		if (result.anchorMatches && ((await verifyGroup(q, true)) || (await ledgers(q, expected))))
			s.fail();
		return result;
	}
	async function settings(q: Query) {
		for (const [name, value] of [
			["foreign_keys", 1],
			["defer_foreign_keys", 0],
			["ignore_check_constraints", 0],
			["writable_schema", 0],
			["query_only", 0],
		] as const) {
			const rows = await q(`PRAGMA ${name}`, []);
			if (rows.length !== 1 || integer(rows[0]?.[name]) !== value) s.fail();
		}
		const journal = (await q("PRAGMA main.journal_mode", []))[0]?.journal_mode;
		const sync = integer((await q("PRAGMA main.synchronous", []))[0]?.synchronous);
		if ((journal !== "wal" && journal !== "delete") || (sync !== 2 && sync !== 3)) s.fail();
	}
	async function bindSqlite(q: Query, expected: LedgerTuple) {
		await settings(q);
		if (
			(await inventorySqlite(q)) !== vacant ||
			(await ledgers(q, expected)) ||
			!(await header(q)).anchorMatches
		)
			s.fail();
		await q(ddl, []);
		if (await verifyGroup(q, false)) s.fail();
		await q(insert, args);
		for (const sql of guards) await q(sql, []);
		const verified = await verifySqlite(q);
		if ("reason" in verified || !(await readSqlite(q, verified, expected)).anchorMatches) s.fail();
		// A uniqueness error alone would also be possible with triggers disabled.
		await q("SAVEPOINT rblm_guard", []);
		let refused = false;
		try {
			await q(insert, args);
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!("errno" in error) ||
				error.errno !== 1811 ||
				error.message !== "immutable deployment anchor"
			)
				throw error;
			refused = true;
		}
		if (!refused) s.fail();
		await q("ROLLBACK TO rblm_guard", []);
		await q("RELEASE rblm_guard", []);
		await settings(q);
		if (
			(await q("PRAGMA main.foreign_key_check('rblm_deployment_anchor')", [])).length ||
			(await inventorySqlite(q)) !== present ||
			!(await readSqlite(q, verified, expected)).anchorMatches
		)
			s.fail();
	}
	return {
		async inspect(q: Query) {
			const anchor = await verifySqlite(q);
			return "reason" in anchor ? anchor : readSqlite(q, anchor, s.names);
		},
		compose: { inventorySqlite, verifySqlite, readSqlite, bindSqlite },
	};
}
