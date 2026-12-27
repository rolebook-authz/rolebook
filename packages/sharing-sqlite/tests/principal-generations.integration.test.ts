/**
 * The inherited read session's principal-generation lookup: one tenant-scoped statement per
 * non-empty list, exact typed pairs, input order preserved, and every returned row validated.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HierarchyUnavailableError } from "@rolebook/sharing";
import { createBunSqliteExecutor } from "../src/bun.js";
import { hierarchyControlTables, sqliteInheritedReadSession } from "../src/hierarchy-store.js";
import {
	createResourceSharingMigrations,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { APPLICATION_SCHEMA, resource } from "./support.js";

const tables = hierarchyControlTables();
const ref = (type: string, id: string) => ({ type, id });
const directory = mkdtempSync(join(tmpdir(), "rolebook-principal-generations-"));
const path = join(directory, "db.sqlite");
let executor: ReturnType<typeof createBunSqliteExecutor>;

beforeAll(() => {
	const admin = new Database(path);
	try {
		for (const statement of APPLICATION_SCHEMA) admin.run(statement);
		for (const migration of createResourceSharingMigrations(resource)) admin.run(migration.sql);
		const insert = admin.prepare(
			`INSERT INTO main."${tables.principalGeneration}" (tenant_id, subject_type, subject_id, generation) VALUES (?, ?, ?, ?)`,
		);
		for (const row of [
			["t1", "user", "same", 3],
			["t1", "team", "same", 9_223_372_036_854_775_807n],
			// The other half of a type/ID cross product with the pairs above; never requested.
			["t1", "team", "ann", 77],
			["t1", "user", "ann", 5],
			["t2", "user", "same", 41],
			["t2", "user", "elsewhere", 42],
		] as const)
			insert.run(...row);
	} finally {
		admin.close();
	}
	executor = createBunSqliteExecutor(path);
});
afterAll(() => {
	executor.close();
	rmSync(directory, { recursive: true, force: true });
});

interface Statement {
	readonly sql: string;
	readonly values: readonly SqlValue[];
}

/** Records every statement; `answer` replaces the rows the database returned. */
function recording(answer: (rows: readonly SqlRow[]) => readonly SqlRow[] = (rows) => rows) {
	const statements: Statement[] = [];
	const recorded: ParameterizedSqliteExecutor = {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			statements.push({ sql, values });
			const rows = answer((await executor.query(sql, values)).rows) as readonly TRow[];
			return { rows, rowCount: rows.length };
		},
		transaction: (options, operation) => executor.transaction(options, operation),
	};
	return { statements, session: sqliteInheritedReadSession(recorded, tables) };
}

describe("principal generations on SQLite", () => {
	test("no principals: a frozen empty list and no statement", async () => {
		const { statements, session } = recording();
		const generations = await session.readPrincipalGenerations("t1", []);
		expect(generations).toEqual([]);
		expect(Object.isFrozen(generations)).toBe(true);
		expect(statements).toHaveLength(0);
	});

	test("one statement returns exact typed pairs of one tenant in input order", async () => {
		const { statements, session } = recording();
		const generations = await session.readPrincipalGenerations("t1", [
			ref("user", "ann"),
			ref("team", "same"),
			ref("user", "elsewhere"),
			ref("user", "same"),
			ref("user", "ann"),
		]);
		expect(generations).toEqual([
			{ type: "user", id: "ann", generation: "5" },
			{ type: "team", id: "same", generation: "9223372036854775807" },
			// Stored only in the other tenant: absent here.
			{ type: "user", id: "elsewhere", generation: "0" },
			{ type: "user", id: "same", generation: "3" },
			{ type: "user", id: "ann", generation: "5" },
		]);
		expect(Object.isFrozen(generations)).toBe(true);
		expect(generations.every((entry) => Object.isFrozen(entry))).toBe(true);
		expect(statements).toHaveLength(1);
		// The repeated principal is bound once.
		expect(statements[0]?.values).toEqual([
			"t1",
			JSON.stringify([
				["user", "ann"],
				["team", "same"],
				["user", "elsewhere"],
				["user", "same"],
			]),
		]);
		expect(await session.readPrincipalGenerations("t2", [ref("user", "same")])).toEqual([
			{ type: "user", id: "same", generation: "41" },
		]);
	});

	test("identifiers survive the JSON parameter unchanged", async () => {
		const ids = [`quote"back\\slash`, "line\nbreak", "é😀", "1", "$[0]", "null"];
		const admin = new Database(path);
		try {
			for (const [index, id] of ids.entries())
				admin.run(
					`INSERT INTO main."${tables.principalGeneration}" (tenant_id, subject_type, subject_id, generation) VALUES ('t3', 'user', ?, ?)`,
					[id, index + 1],
				);
		} finally {
			admin.close();
		}
		const { session } = recording();
		expect(
			await session.readPrincipalGenerations(
				"t3",
				ids.map((id) => ref("user", id)),
			),
		).toEqual(ids.map((id, index) => ({ type: "user", id, generation: String(index + 1) })));
	});

	test("the order of the returned rows does not matter", async () => {
		const principals = [ref("user", "same"), ref("user", "ann"), ref("team", "same")];
		const expected = await recording().session.readPrincipalGenerations("t1", principals);
		const reversed = recording((rows) => rows.toReversed());
		expect(await reversed.session.readPrincipalGenerations("t1", principals)).toEqual(expected);
	});

	const good = { subject_type: "user", subject_id: "ann", generation: "5" };
	test.each<[string, readonly SqlRow[]]>([
		["an unrequested ID", [good, { ...good, subject_id: "bob" }]],
		["an unrequested type for a requested ID", [{ ...good, subject_type: "team" }]],
		["a duplicate row", [good, good]],
		["a duplicate row with another generation", [good, { ...good, generation: "6" }]],
		["a null type", [{ ...good, subject_type: null }]],
		["an absent type", [{ subject_id: "ann", generation: "5" }]],
		["an empty type", [{ ...good, subject_type: "" }]],
		["a numeric type", [{ ...good, subject_type: 7, subject_id: "7" }]],
		["a null ID", [{ ...good, subject_id: null }]],
		["an empty ID", [{ ...good, subject_id: "" }]],
		// The text forms of these are requested below, so a coercing decoder would accept them.
		["a numeric ID", [{ ...good, subject_id: 7 }]],
		["a bigint ID", [{ ...good, subject_id: 7n }]],
		["a binary ID", [{ ...good, subject_id: new Uint8Array([97]) }]],
		["a null generation", [{ ...good, generation: null }]],
		["an absent generation", [{ subject_type: "user", subject_id: "ann" }]],
		["a negative generation", [{ ...good, generation: "-1" }]],
		["a generation with a leading zero", [{ ...good, generation: "05" }]],
		["a fractional generation", [{ ...good, generation: 1.5 }]],
		["an empty generation", [{ ...good, generation: "" }]],
		// The stored maximum, 9223372036854775807, is read successfully above.
		[
			"a generation one above the signed 64-bit maximum",
			[{ ...good, generation: "9223372036854775808" }],
		],
		["a 20-digit generation", [{ ...good, generation: "10000000000000000000" }]],
	])("%s is corrupt", async (_name, rows) => {
		const { session } = recording(() => rows);
		const error = await session
			.readPrincipalGenerations("t1", [ref("user", "ann"), ref("user", "7"), ref("7", "7")])
			.then(
				() => undefined,
				(cause: unknown) => cause,
			);
		expect(error).toBeInstanceOf(HierarchyUnavailableError);
		expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
	});

	test("the statement searches the primary key and never scans the table", async () => {
		const { statements, session } = recording();
		await session.readPrincipalGenerations("t1", [ref("user", "ann"), ref("team", "same")]);
		const [statement] = statements;
		if (!statement) throw new Error("expected one statement");
		const plan = (
			await executor.query(`EXPLAIN QUERY PLAN ${statement.sql}`, statement.values)
		).rows.map((row) => String(row.detail));
		const access = plan.filter((detail) => detail.includes(tables.principalGeneration));
		expect(access).toHaveLength(1);
		// The plan text can change between SQLite releases: check only the access and its columns.
		expect(access[0]).toMatch(/^SEARCH\b.*\bUSING\b.*\bINDEX\b/);
		expect(access[0]).not.toMatch(/\bSCAN\b/);
		for (const column of ["tenant_id", "subject_type", "subject_id"])
			expect(access[0]).toMatch(new RegExp(`\\b${column}\\s*=`));
	});
});
