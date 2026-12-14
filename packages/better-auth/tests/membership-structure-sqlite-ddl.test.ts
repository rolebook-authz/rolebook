import { describe, expect, test } from "bun:test";
/**
 * The bounded SQLite DDL reader of the structure inspection (internal, increment 1B.2d.2): its
 * tokenizer (comments, quoting, literals, budgets, unreadable input), exact trigger matching and
 * the table-declaration comparison, by difference class, against stored DDL the
 * `@rolebook/sharing-sqlite` 3.54.0 migrations produce (copied here as fixtures): comment and
 * string decoys, nested parentheses, quoted keywords, duplicate or weaker clauses, deferral, and
 * every budget overflow, with the 65,536-byte budget measured in stored bytes of UTF-8, UTF-16LE
 * and UTF-16BE; and the `table_xinfo` columns derived from audited templates, with every form the
 * derivation refuses. Pure: no database.
 */
import {
	DDL_LIMITS,
	foldAscii,
	sqliteTemplateColumns,
	tableDdlDifference,
	tokenizeSqlite,
	triggerDdlMatches,
	withinByteBudget,
} from "../src/membership-structure-sqlite-ddl.js";

const INVITATION = `CREATE TABLE "rb_f00_rolebook_invitation" (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  invitation_id TEXT NOT NULL,
  recipient_subject_type TEXT,
  recipient_subject_id TEXT,
  recipient_email TEXT,
  role TEXT NOT NULL,
  token_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  consumed_at INTEGER,
  consumed_by_type TEXT,
  consumed_by_id TEXT,
  revoked_at INTEGER,
  revoked_by_type TEXT,
  revoked_by_id TEXT,
  membership_expires_at INTEGER,
  PRIMARY KEY (tenant_id, resource_id, invitation_id),
  CHECK ((recipient_email IS NOT NULL AND recipient_subject_type IS NULL AND recipient_subject_id IS NULL)
    OR (recipient_email IS NULL AND recipient_subject_type IS NOT NULL AND recipient_subject_id IS NOT NULL)),
  CONSTRAINT "rb_f00_rolebook_invitation_resource_fk" FOREIGN KEY (tenant_id, resource_id) REFERENCES "f00s" ("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
) STRICT`;

const BOOTSTRAP = `CREATE TABLE "rolebook_control_admission_bootstrap" (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES "rolebook_control_hierarchy_admission" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  bootstrap_descriptor_digest TEXT NOT NULL CHECK (length(bootstrap_descriptor_digest) = 71 AND bootstrap_descriptor_digest GLOB 'sha256:*'),
  receipt_bootstrap_digest TEXT CHECK (receipt_bootstrap_digest IS NULL OR (length(receipt_bootstrap_digest) = 71 AND receipt_bootstrap_digest GLOB 'sha256:*'))
) STRICT`;

const ADMISSION_DEFAULTS = `CREATE TABLE "rolebook_control_hierarchy_barrier" (
  tenant_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  inheriting_types TEXT NOT NULL DEFAULT '[]'
) STRICT`;

const BIND = `CREATE TRIGGER "rolebook_control_admission_bootstrap_bind" BEFORE INSERT ON "rolebook_control_admission_bootstrap"
BEGIN
  SELECT RAISE(ABORT,'rolebook hierarchy admission bootstrap descriptor is immutable') WHERE EXISTS (SELECT 1 FROM "rolebook_control_admission_bootstrap" WHERE tenant_id=NEW.tenant_id AND bootstrap_descriptor_digest <> NEW.bootstrap_descriptor_digest);
  UPDATE "rolebook_control_hierarchy_admission" SET last_admitted_receipt_digest=NULL,last_admitted_lifecycle_generation=NULL WHERE tenant_id=NEW.tenant_id AND NOT EXISTS (SELECT 1 FROM "rolebook_control_admission_bootstrap" WHERE tenant_id=NEW.tenant_id);
END`;

/** One exact, single replacement in a fixture. */
function edit(sql: string, from: string, to: string): string {
	expect(sql.split(from).length).toBe(2);
	return sql.replace(from, to);
}

describe("tokenizer", () => {
	test("reads keywords, quoted names, literals and punctuation", () => {
		expect(
			tokenizeSqlite(`CREATE "a""b" [c d] \`e\` 'it''s' x'0A' 0x1F 1.5e-3 .5 a->>b <> ;`),
		).toEqual([
			{ kind: "word", text: "CREATE" },
			{ kind: "quoted", text: 'a"b' },
			{ kind: "quoted", text: "c d" },
			{ kind: "quoted", text: "e" },
			{ kind: "string", text: "it's" },
			{ kind: "blob", text: "0a" },
			{ kind: "number", text: "0x1F" },
			{ kind: "number", text: "1.5e-3" },
			{ kind: "number", text: ".5" },
			{ kind: "word", text: "a" },
			{ kind: "punct", text: "->>" },
			{ kind: "word", text: "b" },
			{ kind: "punct", text: "<>" },
			{ kind: "punct", text: ";" },
		]);
	});

	test("ignores comments and whitespace, never their contents", () => {
		expect(tokenizeSqlite("a -- CHECK (x)\n/* CHECK (y) */ b\t\r\n\f")).toEqual([
			{ kind: "word", text: "a" },
			{ kind: "word", text: "b" },
		]);
		expect(tokenizeSqlite("a -- trailing")).toEqual([{ kind: "word", text: "a" }]);
	});

	test("folds only ASCII", () => {
		expect(foldAscii("ÄbC_Ω")).toBe("Äbc_Ω");
	});

	test("refuses what it cannot read with certainty", () => {
		for (const sql of [
			undefined,
			null,
			42,
			"a\0b",
			"'open",
			'"open',
			"[open",
			"`open",
			"/* open",
			"x'0A",
			"(a",
			"a)",
			"a @ b",
			"a ? b",
			"a # b",
			"1abc",
			"1e",
		])
			expect([sql, tokenizeSqlite(sql)]).toEqual([sql, undefined]);
	});

	test("budgets: stored bytes, tokens and nesting", () => {
		expect(DDL_LIMITS.bytes).toBe(65_536);
		expect(tokenizeSqlite(" ".repeat(DDL_LIMITS.bytes))).toEqual([]);
		expect(tokenizeSqlite(" ".repeat(DDL_LIMITS.bytes + 1))).toBeUndefined();
		expect(tokenizeSqlite("a ".repeat(DDL_LIMITS.tokens))?.length).toBe(DDL_LIMITS.tokens);
		expect(tokenizeSqlite("a ".repeat(DDL_LIMITS.tokens + 1))).toBeUndefined();
		const nested = (depth: number) => `${"(".repeat(depth)}${")".repeat(depth)}`;
		expect(tokenizeSqlite(nested(DDL_LIMITS.depth))?.length).toBe(2 * DDL_LIMITS.depth);
		expect(tokenizeSqlite(nested(DDL_LIMITS.depth + 1))).toBeUndefined();
	});

	test("the byte budget in each stored encoding", () => {
		// UTF-8: a two-byte character counts twice, so fewer than 65,536 characters can exceed it.
		const utf8 = (extra: number) =>
			`a -- ${"é".repeat(1_000)}${"x".repeat(65_536 - 5 - 2_000 + extra)}`;
		expect(Buffer.byteLength(utf8(0), "utf8")).toBe(65_536);
		expect(utf8(1).length).toBeLessThan(65_536);
		expect(Buffer.byteLength(utf8(1), "utf8")).toBe(65_537);
		expect(tokenizeSqlite(utf8(0))).toEqual([{ kind: "word", text: "a" }]);
		expect(tokenizeSqlite(utf8(0), "utf8")).toEqual([{ kind: "word", text: "a" }]);
		expect(tokenizeSqlite(utf8(1))).toBeUndefined();
		expect(withinByteBudget(utf8(1), "utf8")).toBe(false);
		// A four-byte character (a surrogate pair) is four stored UTF-8 bytes, four UTF-16 bytes.
		const astral = `a --${"😀".repeat(16_383)}${"x".repeat(2)}`;
		expect(Buffer.byteLength(astral, "utf8")).toBe(65_538);
		expect(tokenizeSqlite(astral, "utf8")).toBeUndefined();
		expect(tokenizeSqlite(astral, "utf16le")).toBeUndefined();
		// UTF-16: two bytes per code unit, so at most 32,768 of them, whatever they are.
		for (const encoding of ["utf16le", "utf16be"] as const) {
			expect(tokenizeSqlite(" ".repeat(32_768), encoding)).toEqual([]);
			expect(tokenizeSqlite(" ".repeat(32_769), encoding)).toBeUndefined();
			expect(tokenizeSqlite(`a -- ${"é".repeat(32_763)}`, encoding)).toEqual([
				{ kind: "word", text: "a" },
			]);
			expect(tokenizeSqlite(`a -- ${"é".repeat(32_764)}`, encoding)).toBeUndefined();
			expect(withinByteBudget("x".repeat(65_537), encoding)).toBe(false);
			expect(triggerDdlMatches(`${BIND}${" ".repeat(32_769 - BIND.length)}`, BIND, encoding)).toBe(
				false,
			);
			expect(triggerDdlMatches(`${BIND}${" ".repeat(32_768 - BIND.length)}`, BIND, encoding)).toBe(
				true,
			);
			expect(
				tableDdlDifference(
					`${INVITATION}${" ".repeat(32_769 - INVITATION.length)}`,
					INVITATION,
					encoding,
				),
			).toBe("relation");
			expect(
				tableDdlDifference(
					`${INVITATION}${" ".repeat(32_768 - INVITATION.length)}`,
					INVITATION,
					encoding,
				),
			).toBeUndefined();
		}
		// The same 32,769 spaces fit UTF-8.
		expect(tokenizeSqlite(" ".repeat(32_769), "utf8")).toEqual([]);
		expect(withinByteBudget(" ".repeat(65_536), "utf8")).toBe(true);
	});
});

describe("triggers", () => {
	test("match token for token, keywords folded, comments and layout ignored", () => {
		expect(triggerDdlMatches(BIND, BIND)).toBe(true);
		const relaid = BIND.replaceAll("\n  ", " /* layout */ ").replace(
			"BEFORE INSERT",
			"before   insert",
		);
		expect(triggerDdlMatches(relaid, BIND)).toBe(true);
	});

	test("refuse any other body, target, timing, literal or quoting", () => {
		for (const [from, to] of [
			["BEFORE INSERT", "AFTER INSERT"],
			["BEFORE INSERT", "BEFORE UPDATE"],
			['ON "rolebook_control_admission_bootstrap"', 'ON "other"'],
			["is immutable')", "is mutable')"],
			["<> NEW.bootstrap_descriptor_digest", "= NEW.bootstrap_descriptor_digest"],
			["last_admitted_receipt_digest=NULL,", ""],
			["NOT EXISTS", "EXISTS"],
			["\nEND", "\n  SELECT 1;\nEND"],
			['"rolebook_control_admission_bootstrap_bind"', "rolebook_control_admission_bootstrap_bind"],
		] as const)
			expect([from, triggerDdlMatches(edit(BIND, from, to), BIND)]).toEqual([from, false]);
		expect(triggerDdlMatches(`${BIND};`, BIND)).toBe(false);
		expect(triggerDdlMatches(`-- ${BIND}`, BIND)).toBe(false);
		expect(triggerDdlMatches(undefined, BIND)).toBe(false);
		expect(triggerDdlMatches(`${BIND} '`, BIND)).toBe(false);
	});
});

describe("table declarations", () => {
	test("the same declaration matches, in any column or constraint order, with any layout", () => {
		expect(tableDdlDifference(INVITATION, INVITATION)).toBeUndefined();
		expect(tableDdlDifference(BOOTSTRAP, BOOTSTRAP)).toBeUndefined();
		expect(tableDdlDifference(ADMISSION_DEFAULTS, ADMISSION_DEFAULTS)).toBeUndefined();
		const reordered = edit(
			edit(INVITATION, "  tenant_id TEXT NOT NULL,\n", ""),
			"  membership_expires_at INTEGER,\n",
			"  membership_expires_at INTEGER,\n  /* moved */ TENANT_ID text not null,\n",
		);
		expect(tableDdlDifference(reordered, INVITATION)).toBeUndefined();
		// Column clauses in another order, and an ALTER-appended column at the end.
		const clauses = edit(
			BOOTSTRAP,
			"TEXT PRIMARY KEY NOT NULL REFERENCES",
			"TEXT NOT NULL PRIMARY KEY REFERENCES",
		);
		expect(tableDdlDifference(clauses, BOOTSTRAP)).toBeUndefined();
	});

	test("each difference is reported by class, in evaluation order", () => {
		const cases: readonly (readonly [string, string, string, string])[] = [
			[INVITATION, ") STRICT", ") STRICT, WITHOUT ROWID", "relation"],
			[INVITATION, ") STRICT", ")", "relation"],
			[INVITATION, '"rb_f00_rolebook_invitation" (', '"other" (', "relation"],
			[INVITATION, "  role TEXT NOT NULL,\n", "", "column"],
			[INVITATION, "  role TEXT NOT NULL,\n", "  role TEXT NOT NULL,\n  extra TEXT,\n", "column"],
			[INVITATION, "role TEXT NOT NULL", "role ANY NOT NULL", "column"],
			[INVITATION, "role TEXT NOT NULL", "role TEXT", "column"],
			[INVITATION, "recipient_email TEXT,", "recipient_email TEXT NOT NULL,", "column"],
			[INVITATION, "role TEXT NOT NULL", "role TEXT NOT NULL COLLATE NOCASE", "collation"],
			[INVITATION, "role TEXT NOT NULL", "role TEXT NOT NULL COLLATE BINARY", "collation"],
			[INVITATION, "role TEXT NOT NULL", "role TEXT NOT NULL DEFAULT 'owner'", "default"],
			[ADMISSION_DEFAULTS, "DEFAULT 0", "DEFAULT 1", "default"],
			[ADMISSION_DEFAULTS, "DEFAULT '[]'", "DEFAULT '[ ]'", "default"],
			[
				INVITATION,
				"PRIMARY KEY (tenant_id, resource_id, invitation_id)",
				"PRIMARY KEY (tenant_id, invitation_id, resource_id)",
				"primary_key",
			],
			[
				INVITATION,
				"PRIMARY KEY (tenant_id, resource_id, invitation_id)",
				"UNIQUE (tenant_id, resource_id, invitation_id)",
				"primary_key",
			],
			[INVITATION, "role TEXT NOT NULL", "role TEXT NOT NULL UNIQUE", "index"],
			[
				INVITATION,
				"ON UPDATE CASCADE\n",
				"ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED\n",
				"foreign_key",
			],
			[INVITATION, "ON DELETE CASCADE", "ON DELETE SET NULL", "foreign_key"],
			[INVITATION, '("tenant_id", "id")', '("id", "tenant_id")', "foreign_key"],
			[INVITATION, '"f00s"', '"f01s"', "foreign_key"],
			[BOOTSTRAP, "ON UPDATE RESTRICT,", "ON UPDATE RESTRICT MATCH FULL,", "foreign_key"],
			[BOOTSTRAP, "ON UPDATE RESTRICT,", "ON UPDATE RESTRICT NOT DEFERRABLE,", "foreign_key"],
			[
				INVITATION,
				"recipient_subject_id IS NOT NULL))",
				"recipient_subject_id IS NOT NULL) OR 1)",
				"check",
			],
			[INVITATION, "    OR (recipient_email IS NULL", "    AND (recipient_email IS NULL", "check"],
			[BOOTSTRAP, "= 71 AND bootstrap", "= 72 AND bootstrap", "check"],
			[BOOTSTRAP, "GLOB 'sha256:*'),", "GLOB 'sha256:*' OR 1),", "check"],
			[
				BOOTSTRAP,
				"receipt_bootstrap_digest IS NULL OR",
				"receipt_bootstrap_digest IS NOT NULL OR",
				"check",
			],
		];
		for (const [sql, from, to, kind] of cases)
			expect([to, tableDdlDifference(edit(sql, from, to), sql)]).toEqual([to, kind]);
	});

	test("the first class wins when several differ", () => {
		const both = edit(
			edit(INVITATION, "role TEXT NOT NULL", "role TEXT NOT NULL COLLATE NOCASE"),
			") STRICT",
			")",
		);
		expect(tableDdlDifference(both, INVITATION)).toBe("relation");
		const later = edit(
			edit(INVITATION, "role TEXT NOT NULL", "role TEXT NOT NULL DEFAULT 'x'"),
			"ON DELETE CASCADE",
			"ON DELETE SET NULL",
		);
		expect(tableDdlDifference(later, INVITATION)).toBe("default");
	});

	test("comment and string decoys never stand in for a clause", () => {
		const commented = edit(INVITATION, "  CHECK ((recipient_email", "  -- CHECK ((recipient_email");
		expect(tableDdlDifference(commented, INVITATION)).not.toBeUndefined();
		const hidden = edit(
			INVITATION,
			"  CHECK ((recipient_email IS NOT NULL",
			"  /* CHECK ((recipient_email IS NOT NULL */ CHECK ((1",
		);
		expect(tableDdlDifference(hidden, INVITATION)).toBe("check");
		const collateInString = edit(
			INVITATION,
			"role TEXT NOT NULL",
			"role TEXT NOT NULL CHECK (role <> 'COLLATE NOCASE')",
		);
		expect(tableDdlDifference(collateInString, INVITATION)).toBe("check");
		const quotedKeyword = edit(INVITATION, "role TEXT NOT NULL", 'role TEXT "NOT" NULL');
		expect(tableDdlDifference(quotedKeyword, INVITATION)).toBe("column");
	});

	test("anything but one readable CREATE TABLE is a relation difference", () => {
		for (const sql of [
			undefined,
			"",
			"CREATE VIEW v AS SELECT 1",
			"CREATE TABLE t AS SELECT 1",
			"CREATE TABLE (a TEXT)",
			`${INVITATION.slice(0, -10)}`,
			edit(INVITATION, "  role TEXT NOT NULL,\n", "  role TEXT NOT NULL,\n  ROLE TEXT,\n"),
			edit(INVITATION, "  role TEXT NOT NULL,\n", "  ,\n"),
			INVITATION.replace(") STRICT", `) STRICT${" ".repeat(DDL_LIMITS.bytes)}`),
		])
			expect(tableDdlDifference(sql, INVITATION)).toBe("relation");
		expect(tableDdlDifference(INVITATION, "not a table")).toBe("relation");
	});
});

describe("template columns", () => {
	test("the table_xinfo columns of audited templates", () => {
		expect(sqliteTemplateColumns(ADMISSION_DEFAULTS)).toEqual([
			{ name: "tenant_id", type: "TEXT", notNull: true, defaultValue: null, pk: 1 },
			{ name: "revision", type: "INTEGER", notNull: true, defaultValue: "0", pk: 0 },
			{ name: "inheriting_types", type: "TEXT", notNull: true, defaultValue: "'[]'", pk: 0 },
		]);
		const invitation = sqliteTemplateColumns(INVITATION);
		expect(invitation?.length).toBe(19);
		expect(invitation?.filter((column) => column.pk > 0)).toEqual([
			{ name: "tenant_id", type: "TEXT", notNull: true, defaultValue: null, pk: 1 },
			{ name: "resource_id", type: "TEXT", notNull: true, defaultValue: null, pk: 2 },
			{ name: "invitation_id", type: "TEXT", notNull: true, defaultValue: null, pk: 3 },
		]);
		expect(invitation?.find((column) => column.name === "recipient_email")).toEqual({
			name: "recipient_email",
			type: "TEXT",
			notNull: false,
			defaultValue: null,
			pk: 0,
		});
		expect(sqliteTemplateColumns(BOOTSTRAP)?.map((column) => [column.name, column.pk])).toEqual([
			["tenant_id", 1],
			["bootstrap_descriptor_digest", 0],
			["receipt_bootstrap_digest", 0],
		]);
		// Lower-case types are reported upper-cased; a PRIMARY KEY column of a STRICT table is NOT NULL.
		expect(
			sqliteTemplateColumns(
				`CREATE TABLE "t" (a text, b integer DEFAULT -1, c TEXT DEFAULT 'it''s', PRIMARY KEY (a, "B")) STRICT`,
			),
		).toEqual([
			{ name: "a", type: "TEXT", notNull: true, defaultValue: null, pk: 1 },
			{ name: "b", type: "INTEGER", notNull: true, defaultValue: "-1", pk: 2 },
			{ name: "c", type: "TEXT", notNull: false, defaultValue: "'it''s'", pk: 0 },
		]);
		expect(
			sqliteTemplateColumns(`CREATE TABLE "t" (a TEXT PRIMARY KEY, b INTEGER DEFAULT +2 NOT NULL)`),
		).toEqual([
			{ name: "a", type: "TEXT", notNull: false, defaultValue: null, pk: 1 },
			{ name: "b", type: "INTEGER", notNull: true, defaultValue: "+2", pk: 0 },
		]);
	});

	test("forms the derivation does not read", () => {
		for (const ddl of [
			"not a table",
			`CREATE TABLE "t" (a TEXT) STRICT`,
			`CREATE TABLE "t" (a VARCHAR(10) PRIMARY KEY) STRICT`,
			`CREATE TABLE "t" (a UNSIGNED BIG INT PRIMARY KEY) STRICT`,
			`CREATE TABLE "t" (a PRIMARY KEY) STRICT`,
			`CREATE TABLE "t" (a TEXT PRIMARY KEY, b INTEGER DEFAULT (1 + 1)) STRICT`,
			`CREATE TABLE "t" (a TEXT PRIMARY KEY, b INTEGER DEFAULT CURRENT_TIME) STRICT`,
			`CREATE TABLE "t" (a TEXT PRIMARY KEY, b TEXT PRIMARY KEY) STRICT`,
			`CREATE TABLE "t" (a TEXT PRIMARY KEY, b TEXT, PRIMARY KEY (b)) STRICT`,
			`CREATE TABLE "t" (a TEXT, PRIMARY KEY (a, a)) STRICT`,
			`CREATE TABLE "t" (a TEXT, PRIMARY KEY (a COLLATE NOCASE)) STRICT`,
			`CREATE TABLE "t" (a TEXT, PRIMARY KEY (missing)) STRICT`,
			`CREATE TABLE "t" (a TEXT, PRIMARY KEY) STRICT`,
		])
			expect([ddl, sqliteTemplateColumns(ddl)]).toEqual([ddl, undefined]);
	});
});
