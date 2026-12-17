import { Database } from "bun:sqlite";
import { expect, test, setDefaultTimeout } from "bun:test";
import { captureBinding } from "../src/membership-binding-config.js";
import { scanSource } from "../src/membership-enrollment-source.js";
import type { Row } from "../src/membership-evidence.js";
import {
	created,
	denied,
	membership,
	options,
	replay,
	single,
	sources,
	sqlite,
	sqliteWorld,
} from "./membership-enrollment-fixtures.js";

setDefaultTimeout(60000);
for (const size of [1, 64, 65, 143]) {
	test(`all ${size} source keys page and verify at generation one`, async () => {
		const w = await sqliteWorld(single);
		try {
			const insert = w.db.prepare('INSERT INTO "user"(id) VALUES (?)');
			const ids = Array.from({ length: size }, (_, i) => `id-${i}-🧭`);
			for (const id of ids.reverse()) insert.run(id);
			insert.finalize();
			expect(await w.owner.enroll(w.db)).toEqual(created);
			expect(
				w.observer
					.query(
						"SELECT subject_id,generation,state,membership_incarnation,user_incarnation FROM rb_binding ORDER BY subject_id",
					)
					.values() as unknown[][],
			).toEqual(ids.sort().map((id) => [id, 1, "active", null, null]));
			expect(await w.owner.enroll(w.db)).toEqual(replay);
			w.db.exec("INSERT INTO \"user\"(id) VALUES ('added')");
			expect(await w.owner.enroll(w.db)).toEqual(denied("enrollment_mismatch"));
		} finally {
			w.close();
		}
	});
}

test("source classification never drops orphans, malformed values or ineligible duplicates", async () => {
	const w = await sqliteWorld(membership);
	try {
		const { db, owner } = w;
		for (const change of [
			'DELETE FROM "user"',
			'UPDATE "user" SET disabled=2',
			'UPDATE "user" SET disabled=0.1',
			'UPDATE "user" SET account=NULL',
			"UPDATE \"user\" SET account=x'80'",
			"UPDATE member SET status=CAST(x'FF' AS TEXT)",
			"UPDATE member SET tenure=NULL",
			"UPDATE member SET tenure=''",
			"UPDATE member SET tenure=x'31'",
			"UPDATE member SET org=x'31'",
			"UPDATE member SET org=char(65279)||'id'",
			"UPDATE member SET org=char(65534)||'id'",
			"UPDATE member SET org='a'||char(0)||'b'",
			"UPDATE member SET org=printf('%0129d',1)",
			"UPDATE member SET org=CAST(x'FF' AS TEXT)",
		]) {
			db.exec(
				`DELETE FROM member;DELETE FROM "user";INSERT INTO "user" VALUES('u','A',0);INSERT INTO member VALUES('tenant','u','M','');${change}`,
			);
			expect(await owner.enroll(db)).toEqual(denied("source_invalid"));
			expect(
				w.observer.query("SELECT name FROM sqlite_schema WHERE name='rb_binding'").get(),
			).toBeNull();
		}
		db.exec(`DROP TABLE member; CREATE TABLE member(org TEXT NOT NULL,uid TEXT NOT NULL,tenure TEXT,status TEXT);
 INSERT INTO member VALUES('t','u','M',''),('t','u','M2','off')`);
		expect(await owner.enroll(db)).toEqual(denied("schema_incompatible"));
	} finally {
		w.close();
	}
});

test("bounded incarnations retain a leading mark, Unicode spelling and embedded zero bytes", async () => {
	const w = await sqliteWorld();
	try {
		w.db.exec(`INSERT INTO "user" VALUES ('u',char(65279)||'a'||char(0)||'b',0);
 INSERT INTO member VALUES ('t','u',printf('%04097d',1),'')`);
		expect(await w.owner.enroll(w.db)).toEqual(denied("batch_limit"));
		w.db.exec("UPDATE member SET tenure=char(65279)||char(101)||char(769)");
		expect(await w.owner.enroll(w.db)).toEqual(created);
		expect(
			w.observer
				.query("SELECT hex(membership_incarnation),hex(user_incarnation) FROM rb_binding")
				.values(),
		).toEqual([["EFBBBF65CC81", "EFBBBF610062"]]);
		expect(await w.owner.enroll(w.db)).toEqual(replay);
	} finally {
		w.close();
	}
});

test("accept exactly 100,000 keys and 64 MiB, refuse one more key or byte", async () => {
	const db = new Database();
	try {
		db.exec(sources(false, false));
		const run = async (sql: string, v: readonly string[]) => {
			const s = db.prepare(sql);
			try {
				return s.all(...v) as Row[];
			} finally {
				s.finalize();
			}
		};
		db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100000)
 INSERT INTO "user"(id) SELECT printf('%06d',i) FROM n`);
		const c = captureBinding(options(false, single), sqlite);
		expect(await scanSource(c, run)).toHaveLength(100000);
		db.exec(`INSERT INTO "user"(id) VALUES ('100001')`);
		expect(await scanSource(c, run)).toBe("batch_limit");
		db.exec(`DELETE FROM "user" WHERE id>'016384';UPDATE "user" SET account=printf('%04081d',1)`);
		const large = captureBinding(
			options(false, { ...single, user: { incarnation: "account" } }),
			sqlite,
		);
		// 16,384 rows of 9 tenant bytes, 6 ID bytes and 4,081 incarnation bytes.
		expect(await scanSource(large, run)).toHaveLength(16384);
		db.exec(`UPDATE "user" SET account=account||'x' WHERE id='016384'`);
		expect(await scanSource(large, run)).toBe("batch_limit");
	} finally {
		db.close();
	}
});

test("oversized eligibility is suppressed before transfer and large predicates shrink pages", async () => {
	const db = new Database();
	const maximum = 64 * 1024 * 1024;
	const capture = (equals: string) =>
		captureBinding(
			options(false, { ...single, user: { eligibility: { column: "account", equals } } }),
			sqlite,
		);
	try {
		db.exec(sources(false, false));
		let calls = 0;
		const pages: number[] = [];
		const run = async (sql: string, v: readonly string[]) => {
			calls++;
			const statement = db.prepare(sql);
			try {
				const rows = statement.all(...v) as Row[];
				pages.push(rows.length);
				for (const row of rows) if (row.u_eligible_long === 1) expect(row.u_eligible).toBeNull();
				return rows;
			} finally {
				statement.finalize();
			}
		};
		expect(await scanSource(capture("x".repeat(maximum + 1)), run)).toBe("batch_limit");
		expect(calls).toBe(0);
		db.exec(`INSERT INTO "user"(id,account) VALUES ('a',printf('%0${maximum + 1}d',1))`);
		expect(await scanSource(capture("ok"), run)).toBe("batch_limit");
		expect(pages).toEqual([1]);
		pages.length = 0;
		const size = 2 * 1024 * 1024;
		db.exec(`DELETE FROM "user"; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<33)
		 INSERT INTO "user"(id,account) SELECT printf('%02d',i),'small' FROM n`);
		expect(await scanSource(capture("0".repeat(size)), run)).toEqual([]);
		expect(pages).toEqual([15, 1, 15, 1, 3]);
	} finally {
		db.close();
	}
});

for (const encoding of ["UTF-16be", "UTF-16le"]) {
	test(`${encoding} measures stored incarnation bytes and decodes them losslessly`, async () => {
		const w = await sqliteWorld({ ...single, user: { incarnation: "account" } }, 1, true, encoding);
		try {
			w.db.exec(`INSERT INTO "user"(id,account) VALUES ('中',printf('%02049d',1))`);
			expect(await w.owner.enroll(w.db)).toEqual(denied("batch_limit"));
			const value = "中🧭é".repeat(512);
			w.db.prepare('UPDATE "user" SET account=?').run(value);
			expect(w.db.query('SELECT octet_length(account) FROM "user"').values()).toEqual([[4096n]]);
			expect(await w.owner.enroll(w.db)).toEqual(created);
			expect(w.observer.query("SELECT user_incarnation FROM rb_binding").values()).toEqual([
				[value],
			]);
			expect(await w.owner.enroll(w.db)).toEqual(replay);
		} finally {
			w.close();
		}
	});
}

test("SQLite suppresses 33 MiB before hex can expand it to 66 MiB", async () => {
	const size = 33 * 1024 * 1024;
	const tenancy = {
		...single,
		user: { eligibility: { column: "account", equals: "x".repeat(size) } },
	};
	const w = await sqliteWorld(tenancy);
	try {
		w.db.exec(`INSERT INTO "user"(id,account) VALUES ('a',printf('%0${size}d',1))`);
		const answer = await scanSource(
			captureBinding(options(false, tenancy), sqlite),
			async (sql, values) => {
				const statement = w.db.prepare(sql);
				try {
					const rows = statement.all(...values) as Row[];
					expect(rows).toHaveLength(1);
					expect(rows[0]?.u_eligible === null).toBe(true);
					expect(rows[0]?.u_eligible_long).toBe(1);
					return rows;
				} finally {
					statement.finalize();
				}
			},
		);
		expect(answer).toBe("batch_limit");
		expect(await w.owner.enroll(w.db)).toEqual(denied("batch_limit"));
	} finally {
		w.close();
	}
});

test("membership lookahead projects only keys, guards and encoding", async () => {
	const w = await sqliteWorld();
	try {
		w.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<65)
			INSERT INTO "user" SELECT CAST(i AS TEXT),'A',0 FROM n;
			INSERT INTO member SELECT 't',id,'M','' FROM "user"`);
		let checked = false;
		const result = await scanSource(captureBinding(w.config, sqlite), async (sql, values) => {
			const stmt = w.db.prepare(sql);
			try {
				const rows = stmt.all(...values) as Row[];
				if (sql.endsWith("LIMIT 1")) {
					checked = true;
					expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
						"m_subject",
						"m_subject_long",
						"m_tenant",
						"m_tenant_long",
						"rb_encoding",
						"u_id",
						"u_id_long",
					]);
					expect(sql).not.toMatch(
						/u_incarnation|m_tenure|u_eligible|m_eligible|account|tenure|disabled|status/,
					);
				}
				return rows;
			} finally {
				stmt.finalize();
			}
		});
		expect(result).toHaveLength(65);
		expect(checked).toBe(true);
	} finally {
		w.close();
	}
});
