import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParameterizedSqliteExecutor, SqlValue } from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor, type OwnedExecutor } from "@rolebook/sharing-sqlite/bun";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import { MAX_TEAMS_PER_SUBJECT, TeamDirectoryError } from "../src/index.js";
import {
	createSqliteTeamDirectory,
	DEFAULT_SQLITE_TEAM_TABLES,
	type SqliteTeamDirectoryTables,
} from "../src/sqlite.js";
import {
	binaryOrder,
	expectMembersConsistentWithTeamsOf,
	seededMemberships,
	traverseMembers,
} from "./members-of-world.js";
import { sqlAll, sqlGet, sqlRun } from "./sqlite-statements.js";
import { tenantA, tenantB } from "./support.js";

const design = { type: "team", id: "design" } as const;
const openDatabases: OwnedExecutor[] = [];
const tempDirs: string[] = [];

async function cleanupResources(): Promise<void> {
	for (const db of openDatabases.splice(0)) await db.close();
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

afterEach(cleanupResources);
afterAll(cleanupResources);

function openMemoryDb(): OwnedExecutor {
	const db = createBunSqliteExecutor(":memory:");
	openDatabases.push(db);
	return db;
}

type SqliteStoreMode = "tenant-column" | "globally-unique";

function tablesFor(mode: SqliteStoreMode): SqliteTeamDirectoryTables | undefined {
	if (mode === "tenant-column") return undefined;
	return {
		team: { table: "team", idColumn: "id", tenantColumn: "tenant_id" },
		member: { table: "team_member", teamIdColumn: "team_id", subjectIdColumn: "user_id" },
		teamIdsGloballyUnique: true,
	};
}

async function createSeededDb(
	mode: SqliteStoreMode,
	db: OwnedExecutor = openMemoryDb(),
): Promise<OwnedExecutor> {
	await sqlRun(
		db,
		"CREATE TABLE team (tenant_id TEXT NOT NULL, id TEXT PRIMARY KEY, UNIQUE (tenant_id, id))",
	);
	if (mode === "tenant-column") {
		// Omit UNIQUE (team_id, user_id) so duplicate membership rows can be tested directly.
		await sqlRun(
			db,
			"CREATE TABLE team_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT, FOREIGN KEY (tenant_id, team_id) REFERENCES team (tenant_id, id) ON DELETE CASCADE)",
		);
	} else {
		await sqlRun(
			db,
			"CREATE TABLE team_member (team_id TEXT NOT NULL, user_id TEXT, FOREIGN KEY (team_id) REFERENCES team (id) ON DELETE CASCADE)",
		);
	}
	for (const [tenantId, teamId] of [
		[tenantA, "design"],
		[tenantA, "marketing"],
		[tenantA, "empty_team"],
		[tenantB, "research"],
	] as const) {
		await sqlRun(db, "INSERT INTO team (tenant_id, id) VALUES (?, ?)", [tenantId, teamId]);
	}
	for (const [tenantId, teamId, userId] of seededMemberships()) {
		if (mode === "tenant-column") {
			await sqlRun(db, "INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, ?, ?)", [
				tenantId,
				teamId,
				userId,
			]);
		} else {
			await sqlRun(db, "INSERT INTO team_member (team_id, user_id) VALUES (?, ?)", [
				teamId,
				userId,
			]);
		}
	}
	// Duplicate pair must be deduplicated before limit.
	if (mode === "tenant-column") {
		await sqlRun(db, "INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, ?, ?)", [
			tenantA,
			"design",
			"alice",
		]);
	} else {
		await sqlRun(db, "INSERT INTO team_member (team_id, user_id) VALUES (?, ?)", [
			"design",
			"alice",
		]);
	}
	return db;
}

function directoryFor(executor: ParameterizedSqliteExecutor, mode: SqliteStoreMode) {
	const tables = tablesFor(mode);
	return createSqliteTeamDirectory(tables === undefined ? { executor } : { executor, tables });
}

function trackingExecutor(
	base: ParameterizedSqliteExecutor,
	onQuery: (sql: string, rows: number) => void,
): ParameterizedSqliteExecutor {
	return {
		async query<TRow extends Record<string, unknown>>(sql: string, values?: readonly SqlValue[]) {
			const result = await base.query<TRow>(sql, values);
			onQuery(sql, result.rows.length);
			return result;
		},
		transaction(options, operation) {
			return base.transaction(options, operation);
		},
	};
}

async function rejectsWith(call: Promise<unknown>, code: string): Promise<void> {
	await expect(call).rejects.toBeInstanceOf(TeamDirectoryError);
	await expect(call).rejects.toMatchObject({ name: "TeamDirectoryError", code });
}

for (const mode of ["tenant-column", "globally-unique"] as const) {
	describe(`SQLite membersOf (${mode})`, () => {
		test("pages direct members in binary order, exactly once, consistent with teamsOf (A9, A10)", async () => {
			const db = await createSeededDb(mode);
			const directory = directoryFor(db, mode);
			await expectMembersConsistentWithTeamsOf(directory);
			const { ids, pages } = await traverseMembers(directory, tenantA, design, 5);
			expect(pages.map((page) => [page.members.length, page.exhausted])).toEqual([
				[5, false],
				[5, false],
				[3, true],
			]);
			for (const page of pages) {
				expect(Object.isFrozen(page)).toBe(true);
				expect(Object.isFrozen(page.members)).toBe(true);
				for (const member of page.members) expect(Object.isFrozen(member)).toBe(true);
			}
			// A member whose ID names a team is an individual; teams are never expanded.
			expect(ids).toContain("marketing");
			// carol is in marketing only.
			expect(ids).not.toContain("carol");
			expect(ids).toEqual(binaryOrder(ids));
			// Binary, not linguistic, order: "Bob" before "alice".
			expect(ids.indexOf("Bob")).toBeGreaterThanOrEqual(0);
			expect(ids.indexOf("Bob")).toBeLessThan(ids.indexOf("alice"));
		});

		test("answers an empty exhausted page for an empty, missing, cross-tenant, or malformed team/tenant", async () => {
			const queries: string[] = [];
			const db = await createSeededDb(mode);
			const directory = directoryFor(
				trackingExecutor(db, (sql) => queries.push(sql)),
				mode,
			);
			const empty = { members: [], exhausted: true };

			// Malformed group/tenant inputs short-circuit without touching the database.
			for (const [tenantId, group] of [
				[tenantA, { type: "user", id: "design" }],
				[tenantA, { type: "team", id: "" }],
				[tenantA, { type: "team", id: "d".repeat(129) }],
				["", design],
				["t".repeat(129), design],
			] as const) {
				const page = await directory.membersOf({ tenantId, group, limit: 10 });
				expect(page).toEqual(empty);
				expect(Object.isFrozen(page)).toBe(true);
			}
			expect(queries).toEqual([]);

			// Empty, unknown, and cross-tenant teams answer empty exhausted pages.
			for (const [tenantId, group] of [
				[tenantA, { type: "team", id: "empty_team" }],
				[tenantA, { type: "team", id: "missing" }],
				[tenantA, { type: "team", id: "research" }],
				[tenantB, design],
				["tenant_unknown", design],
			] as const) {
				await expect(directory.membersOf({ tenantId, group, limit: 10 })).resolves.toEqual(empty);
			}
		});

		test("rejects an invalid limit and an invalid cursor before any query", async () => {
			const queries: string[] = [];
			const db = await createSeededDb(mode);
			const directory = directoryFor(
				trackingExecutor(db, (sql) => queries.push(sql)),
				mode,
			);
			for (const limit of [0, 101, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, "10" as never])
				await rejectsWith(
					directory.membersOf({ tenantId: tenantA, group: design, limit }),
					"INVALID_LIMIT",
				);
			for (const cursor of ["", "a\0b", "c".repeat(129), 42 as never, null as never])
				await rejectsWith(
					directory.membersOf({ tenantId: tenantA, group: design, limit: 10, cursor }),
					"TEAM_RECORD_INVALID",
				);
			expect(queries).toEqual([]);
		});

		test("treats quotes and SQL fragments in tenants, teams and cursors as data (A11)", async () => {
			const db = await createSeededDb(mode);
			const directory = directoryFor(db, mode);
			for (const [tenantId, id] of [
				[`${tenantA}' OR '1'='1`, "design"],
				[tenantA, "design' OR '1'='1"],
				[tenantA, 'design"; DROP TABLE team; --'],
			] as const) {
				await expect(
					directory.membersOf({ tenantId, group: { type: "team", id }, limit: 100 }),
				).resolves.toEqual({ members: [], exhausted: true });
			}
			const all = (await traverseMembers(directory, tenantA, design, 100)).ids;
			for (const cursor of ["' OR 1=1 --", 'x"; DROP TABLE team_member; --', "o'brien"]) {
				const page = await directory.membersOf({
					tenantId: tenantA,
					group: design,
					limit: 100,
					cursor,
				});
				expect(page.members.map((member) => member.id)).toEqual(
					all.filter((id) => Buffer.compare(Buffer.from(id), Buffer.from(cursor)) > 0),
				);
			}
			const count = await sqlGet<{ n: number }>(db, "SELECT count(*) AS n FROM team_member");
			expect(count?.n).toBeGreaterThan(0);
		});

		test("fails the whole call on malformed member rows (empty, oversized, NULL, BLOB)", async () => {
			const db = await createSeededDb(mode);
			const directory = directoryFor(db, mode);
			const insertBad = async (value: SqlValue) => {
				if (mode === "tenant-column") {
					await sqlRun(
						db,
						"INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'design', ?)",
						[tenantA, value],
					);
				} else {
					await sqlRun(db, "INSERT INTO team_member (team_id, user_id) VALUES ('design', ?)", [
						value,
					]);
				}
			};
			const deleteBad = async (value: SqlValue) => {
				if (value === null) {
					await sqlRun(db, "DELETE FROM team_member WHERE user_id IS NULL");
				} else {
					await sqlRun(
						db,
						"DELETE FROM team_member WHERE user_id = ? AND typeof(user_id) = typeof(?)",
						[value, value],
					);
				}
			};
			for (const bad of [
				"",
				"m".repeat(129),
				null,
				// ASCII bytes in a BLOB must never be coerced into a valid string ID.
				new TextEncoder().encode("alice"),
			] as const) {
				await insertBad(bad);
				await rejectsWith(
					directory.membersOf({ tenantId: tenantA, group: design, limit: 100 }),
					"TEAM_RECORD_INVALID",
				);
				await deleteBad(bad);
			}
			// After cleanup, paging resumes normally.
			await expect(
				directory.membersOf({ tenantId: tenantA, group: design, limit: 1 }),
			).resolves.toMatchObject({ exhausted: false });
		});
	});
}

describe("SQLite membersOf canonical identities, collation, and tenant isolation", () => {
	test("integer and text IDs: one canonical text identity for teams and members, rejecting aliases", async () => {
		const db = openMemoryDb();
		const executor = db;
		const empty = { members: [], exhausted: true };

		// Integer IDs: canonical spelling has no leading zeros or sign.
		await sqlRun(db, "CREATE TABLE int_team (tenant_id TEXT NOT NULL, id INTEGER PRIMARY KEY)");
		await sqlRun(
			db,
			"CREATE TABLE int_member (tenant_id TEXT NOT NULL, team_id INTEGER NOT NULL, user_id INTEGER NOT NULL)",
		);
		await sqlRun(db, "INSERT INTO int_team VALUES (?, 7)", [tenantA]);
		for (const user of [7, 42, 10, 42, 7]) {
			await sqlRun(db, "INSERT INTO int_member VALUES (?, 7, ?)", [tenantA, user]);
		}
		const intDir = createSqliteTeamDirectory({
			executor,
			tables: {
				team: { table: "int_team", idColumn: "id", tenantColumn: "tenant_id" },
				member: {
					table: "int_member",
					teamIdColumn: "team_id",
					subjectIdColumn: "user_id",
					tenantColumn: "tenant_id",
				},
			},
		});
		const intCanonical = ["10", "42", "7"];
		for (const limit of [1, 100]) {
			expect(
				(await traverseMembers(intDir, tenantA, { type: "team", id: "7" }, limit)).ids,
			).toEqual(intCanonical);
		}
		for (const alias of ["007", "+7", " 7"]) {
			await expect(
				intDir.membersOf({ tenantId: tenantA, group: { type: "team", id: alias }, limit: 10 }),
			).resolves.toEqual(empty);
			await expect(
				intDir.teamExists({ tenantId: tenantA, team: { type: "team", id: alias } }),
			).resolves.toBe(false);
		}
		await expect(
			intDir.teamExists({ tenantId: tenantA, team: { type: "team", id: "7" } }),
		).resolves.toBe(true);
		await expect(
			intDir.teamExists({ tenantId: tenantA, team: { type: "user", id: "7" } }),
		).resolves.toBe(false);
		for (const member of intCanonical) {
			const teams = await intDir.teamsOf({
				tenantId: tenantA,
				subject: { type: "user", id: member },
			});
			expect(teams.map((t) => t.id)).toEqual(["7"]);
		}
		// Alias subject ID does not match integer 7.
		expect(
			await intDir.teamsOf({ tenantId: tenantA, subject: { type: "user", id: "007" } }),
		).toEqual([]);

		// Text IDs: case and Unicode normalization forms stay distinct.
		await sqlRun(db, "CREATE TABLE text_team (tenant_id TEXT NOT NULL, id TEXT PRIMARY KEY)");
		await sqlRun(
			db,
			"CREATE TABLE text_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL)",
		);
		await sqlRun(db, "INSERT INTO text_team VALUES (?, 'Design'), (?, 'design')", [
			tenantA,
			tenantA,
		]);
		for (const user of ["bob", "Bob", "é", "e\u0301", "bob", "Design"]) {
			await sqlRun(db, "INSERT INTO text_member VALUES (?, 'Design', ?)", [tenantA, user]);
		}
		await sqlRun(db, "INSERT INTO text_member VALUES (?, 'design', 'other')", [tenantA]);
		const textDir = createSqliteTeamDirectory({
			executor,
			tables: {
				team: { table: "text_team", idColumn: "id", tenantColumn: "tenant_id" },
				member: {
					table: "text_member",
					teamIdColumn: "team_id",
					subjectIdColumn: "user_id",
					tenantColumn: "tenant_id",
				},
			},
		});
		const textCanonical = binaryOrder(["bob", "Bob", "é", "e\u0301", "Design"]);
		for (const limit of [1, 100]) {
			expect(
				(await traverseMembers(textDir, tenantA, { type: "team", id: "Design" }, limit)).ids,
			).toEqual(textCanonical);
		}
		for (const alias of ["DESIGN", "Design ", "Design\u200b"]) {
			await expect(
				textDir.membersOf({ tenantId: tenantA, group: { type: "team", id: alias }, limit: 10 }),
			).resolves.toEqual(empty);
		}
		expect(
			(await traverseMembers(textDir, tenantA, { type: "team", id: "design" }, 1)).ids,
		).toEqual(["other"]);

		// REAL storage class in an untyped/numeric column fails closed instead of coercing to text.
		await sqlRun(db, "CREATE TABLE dyn_team (tenant_id TEXT NOT NULL, id)");
		await sqlRun(db, "CREATE TABLE dyn_member (tenant_id TEXT NOT NULL, team_id, user_id)");
		await sqlRun(db, "INSERT INTO dyn_team VALUES (?, 'design'), (?, 1.5)", [tenantA, tenantA]);
		await sqlRun(db, "INSERT INTO dyn_member VALUES (?, 'design', 1.5), (?, 1.5, 'alice')", [
			tenantA,
			tenantA,
		]);
		const dynDir = createSqliteTeamDirectory({
			executor,
			tables: {
				team: { table: "dyn_team", idColumn: "id", tenantColumn: "tenant_id" },
				member: {
					table: "dyn_member",
					teamIdColumn: "team_id",
					subjectIdColumn: "user_id",
					tenantColumn: "tenant_id",
				},
			},
		});
		await rejectsWith(
			dynDir.membersOf({ tenantId: tenantA, group: design, limit: 10 }),
			"TEAM_RECORD_INVALID",
		);
		await expect(
			dynDir.membersOf({ tenantId: tenantA, group: { type: "team", id: "1.5" }, limit: 10 }),
		).resolves.toEqual(empty);
		await expect(
			dynDir.teamExists({ tenantId: tenantA, team: { type: "team", id: "1.5" } }),
		).resolves.toBe(false);
	});

	test("COLLATE NOCASE columns still enforce exact binary team, member, and tenant matching", async () => {
		const db = openMemoryDb();
		await sqlRun(
			db,
			"CREATE TABLE team (tenant_id TEXT COLLATE NOCASE NOT NULL, id TEXT COLLATE NOCASE PRIMARY KEY)",
		);
		await sqlRun(
			db,
			"CREATE TABLE team_member (tenant_id TEXT COLLATE NOCASE NOT NULL, team_id TEXT COLLATE NOCASE NOT NULL, user_id TEXT COLLATE NOCASE NOT NULL)",
		);
		await sqlRun(db, "INSERT INTO team VALUES (?, 'Design')", [tenantA]);
		await sqlRun(
			db,
			"INSERT INTO team_member VALUES (?, 'Design', 'Zed'), (?, 'Design', 'amy'), (?, 'Design', 'Amy'), (?, 'Design', 'intruder')",
			[tenantA, tenantA, tenantA, tenantA.toUpperCase()],
		);
		const directory = createSqliteTeamDirectory({ executor: db });
		// Wrong team case and wrong tenant case both return empty.
		await expect(
			directory.membersOf({
				tenantId: tenantA,
				group: { type: "team", id: "design" },
				limit: 10,
			}),
		).resolves.toEqual({ members: [], exhausted: true });
		await expect(
			directory.membersOf({
				tenantId: tenantA.toUpperCase(),
				group: { type: "team", id: "Design" },
				limit: 10,
			}),
		).resolves.toEqual({ members: [], exhausted: true });
		// Exact case returns members in binary order with distinct cases preserved, excluding wrong-case tenant.
		const listed = await traverseMembers(directory, tenantA, { type: "team", id: "Design" }, 1);
		expect(listed.ids).toEqual(["Amy", "Zed", "amy"]);
		await expect(
			directory.teamExists({ tenantId: tenantA, team: { type: "team", id: "design" } }),
		).resolves.toBe(false);
		await expect(
			directory.teamExists({ tenantId: tenantA, team: { type: "team", id: "Design" } }),
		).resolves.toBe(true);
	});

	test("tenants sharing a team ID never see each other's members (A9)", async () => {
		const db = openMemoryDb();
		await sqlRun(
			db,
			"CREATE TABLE team (tenant_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (tenant_id, id))",
		);
		await sqlRun(
			db,
			"CREATE TABLE team_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (tenant_id, team_id, user_id))",
		);
		await sqlRun(db, "INSERT INTO team VALUES (?, 'eng'), (?, 'eng')", [tenantA, tenantB]);
		await sqlRun(
			db,
			"INSERT INTO team_member VALUES (?, 'eng', 'ann'), (?, 'eng', 'ben'), (?, 'eng', 'cat'), (?, 'eng', 'dan')",
			[tenantA, tenantB, tenantB, "tenant_c"],
		);
		const directory = createSqliteTeamDirectory({
			executor: db,
			tables: DEFAULT_SQLITE_TEAM_TABLES,
		});
		const eng = { type: "team", id: "eng" } as const;
		expect((await traverseMembers(directory, tenantA, eng, 1)).ids).toEqual(["ann"]);
		expect((await traverseMembers(directory, tenantB, eng, 1)).ids).toEqual(["ben", "cat"]);
		expect((await traverseMembers(directory, "tenant_c", eng, 1)).ids).toEqual([]);
		for (const [tenantId, user, teams] of [
			[tenantA, "ann", ["eng"]],
			[tenantA, "ben", []],
			[tenantB, "ben", ["eng"]],
			[tenantB, "ann", []],
		] as const) {
			expect(
				(await directory.teamsOf({ tenantId, subject: { type: "user", id: user } })).map(
					(team) => team.id,
				),
			).toEqual([...teams]);
		}
	});

	test("validates configuration, supports custom types, and enforces teamsOf bounds", async () => {
		const db = openMemoryDb();
		const executor = db;
		expect(() =>
			createSqliteTeamDirectory({
				executor,
				tables: {
					team: { table: "team", idColumn: "id", tenantColumn: "tenant_id" },
					member: { table: "team_member", teamIdColumn: "team_id", subjectIdColumn: "user_id" },
				},
			}),
		).toThrow(TypeError);
		expect(() =>
			createSqliteTeamDirectory({
				executor,
				tables: { ...DEFAULT_SQLITE_TEAM_TABLES, subjectType: "team", teamType: "team" },
			}),
		).toThrow(TypeError);

		await sqlRun(
			db,
			"CREATE TABLE squad (org_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (org_id, id))",
		);
		await sqlRun(
			db,
			"CREATE TABLE squad_member (org_id TEXT NOT NULL, squad_id TEXT NOT NULL, member_id TEXT NOT NULL)",
		);
		const custom = createSqliteTeamDirectory({
			executor,
			tables: {
				team: { table: "squad", idColumn: "id", tenantColumn: "org_id" },
				member: {
					table: "squad_member",
					teamIdColumn: "squad_id",
					subjectIdColumn: "member_id",
					tenantColumn: "org_id",
				},
				subjectType: "member",
				teamType: "squad",
			},
		});
		await sqlRun(db, "INSERT INTO squad VALUES (?, 'alpha')", [tenantA]);
		await sqlRun(db, "INSERT INTO squad_member VALUES (?, 'alpha', 'm1')", [tenantA]);

		// Team subject has no teams; unsupported subject type throws.
		expect(
			await custom.teamsOf({ tenantId: tenantA, subject: { type: "squad", id: "alpha" } }),
		).toEqual([]);
		await rejectsWith(
			custom.teamsOf({ tenantId: tenantA, subject: { type: "user", id: "m1" } }),
			"UNSUPPORTED_SUBJECT_TYPE",
		);
		expect(
			(
				await custom.membersOf({
					tenantId: tenantA,
					group: { type: "squad", id: "alpha" },
					limit: 10,
				})
			).members,
		).toEqual([{ type: "member", id: "m1" }]);
		expect(
			await custom.membersOf({
				tenantId: tenantA,
				group: { type: "team", id: "alpha" },
				limit: 10,
			}),
		).toEqual({ members: [], exhausted: true });

		// 64 teams succeed; 65th throws TOO_MANY_TEAMS.
		for (let i = 0; i < MAX_TEAMS_PER_SUBJECT; i += 1) {
			const id = `s${String(i).padStart(2, "0")}`;
			await sqlRun(db, "INSERT INTO squad VALUES (?, ?)", [tenantA, id]);
			await sqlRun(db, "INSERT INTO squad_member VALUES (?, ?, 'busy')", [tenantA, id]);
		}
		expect(
			await custom.teamsOf({ tenantId: tenantA, subject: { type: "member", id: "busy" } }),
		).toHaveLength(MAX_TEAMS_PER_SUBJECT);
		await sqlRun(db, "INSERT INTO squad VALUES (?, 's64')", [tenantA]);
		await sqlRun(db, "INSERT INTO squad_member VALUES (?, 's64', 'busy')", [tenantA]);
		await rejectsWith(
			custom.teamsOf({ tenantId: tenantA, subject: { type: "member", id: "busy" } }),
			"TOO_MANY_TEAMS",
		);
	});

	test("rejects mismatched stored membership team keys (COLLATE NOCASE & INTEGER/TEXT aliases) in both modes", async () => {
		for (const mode of ["tenant-column", "globally-unique"] as const) {
			const db = openMemoryDb();
			const executor = db;
			await sqlRun(
				db,
				"CREATE TABLE team (tenant_id TEXT COLLATE NOCASE NOT NULL, id TEXT COLLATE NOCASE PRIMARY KEY)",
			);
			if (mode === "tenant-column") {
				await sqlRun(
					db,
					"CREATE TABLE team_member (tenant_id TEXT COLLATE NOCASE NOT NULL, team_id TEXT COLLATE NOCASE NOT NULL, user_id TEXT NOT NULL)",
				);
				await sqlRun(db, "INSERT INTO team VALUES (?, 'Design')", [tenantA]);
				await sqlRun(db, "INSERT INTO team_member VALUES (?, 'Design', 'exact')", [tenantA]);
				await sqlRun(db, "INSERT INTO team_member VALUES (?, 'design', 'wrong_case')", [tenantA]);
			} else {
				await sqlRun(
					db,
					"CREATE TABLE team_member (team_id TEXT COLLATE NOCASE NOT NULL, user_id TEXT NOT NULL)",
				);
				await sqlRun(db, "INSERT INTO team VALUES (?, 'Design')", [tenantA]);
				await sqlRun(db, "INSERT INTO team_member VALUES ('Design', 'exact')");
				await sqlRun(db, "INSERT INTO team_member VALUES ('design', 'wrong_case')");
			}
			const directory = directoryFor(executor, mode);
			const page = await directory.membersOf({
				tenantId: tenantA,
				group: { type: "team", id: "Design" },
				limit: 10,
			});
			expect(page.members.map((m) => m.id)).toEqual(["exact"]);
			expect(
				await directory.teamsOf({ tenantId: tenantA, subject: { type: "user", id: "wrong_case" } }),
			).toEqual([]);
			expect(
				(
					await directory.teamsOf({ tenantId: tenantA, subject: { type: "user", id: "exact" } })
				).map((team) => ({ type: team.type, id: team.id })),
			).toEqual([{ type: "team", id: "Design" }]);

			// INTEGER team key with TEXT membership key storing alias "007" vs canonical "7".
			const numDb = openMemoryDb();
			const numExec = numDb;
			await sqlRun(numDb, "CREATE TABLE team (tenant_id TEXT NOT NULL, id INTEGER PRIMARY KEY)");
			if (mode === "tenant-column") {
				await sqlRun(
					numDb,
					"CREATE TABLE team_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL)",
				);
				await sqlRun(numDb, "INSERT INTO team VALUES (?, 7)", [tenantA]);
				await sqlRun(numDb, "INSERT INTO team_member VALUES (?, '7', 'canonical')", [tenantA]);
				await sqlRun(numDb, "INSERT INTO team_member VALUES (?, '007', 'alias')", [tenantA]);
			} else {
				await sqlRun(
					numDb,
					"CREATE TABLE team_member (team_id TEXT NOT NULL, user_id TEXT NOT NULL)",
				);
				await sqlRun(numDb, "INSERT INTO team VALUES (?, 7)", [tenantA]);
				await sqlRun(numDb, "INSERT INTO team_member VALUES ('7', 'canonical')");
				await sqlRun(numDb, "INSERT INTO team_member VALUES ('007', 'alias')");
			}
			const numDir = directoryFor(numExec, mode);
			expect(
				(
					await numDir.membersOf({
						tenantId: tenantA,
						group: { type: "team", id: "7" },
						limit: 10,
					})
				).members.map((m) => m.id),
			).toEqual(["canonical"]);
			expect(
				await numDir.teamsOf({ tenantId: tenantA, subject: { type: "user", id: "alias" } }),
			).toEqual([]);
			expect(
				(
					await numDir.teamsOf({ tenantId: tenantA, subject: { type: "user", id: "canonical" } })
				).map((team) => ({ type: team.type, id: team.id })),
			).toEqual([{ type: "team", id: "7" }]);
		}
	});

	test("rejects numeric tenant aliases on INTEGER team and TEXT membership tenant columns", async () => {
		const db = openMemoryDb();
		const executor = db;
		await sqlRun(db, "CREATE TABLE team (tenant_id INTEGER NOT NULL, id TEXT NOT NULL)");
		await sqlRun(
			db,
			"CREATE TABLE team_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL)",
		);
		await sqlRun(db, "INSERT INTO team VALUES (7, 'design')");
		await sqlRun(db, "INSERT INTO team_member VALUES ('7', 'design', 'alice')");
		await sqlRun(db, "INSERT INTO team_member VALUES ('007', 'design', 'alias_tenant_member')");
		const directory = createSqliteTeamDirectory({ executor });

		// Canonical tenant "7" matches team 7 and canonical member '7', never member '007'.
		expect(await directory.teamExists({ tenantId: "7", team: design })).toBe(true);
		expect(
			(await directory.membersOf({ tenantId: "7", group: design, limit: 10 })).members.map(
				(m) => m.id,
			),
		).toEqual(["alice"]);
		expect(
			await directory.teamsOf({
				tenantId: "7",
				subject: { type: "user", id: "alias_tenant_member" },
			}),
		).toEqual([]);

		// Alias tenant "007" matches nothing in teamExists, membersOf, or teamsOf.
		expect(await directory.teamExists({ tenantId: "007", team: design })).toBe(false);
		expect(await directory.membersOf({ tenantId: "007", group: design, limit: 10 })).toEqual({
			members: [],
			exhausted: true,
		});
		expect(
			await directory.teamsOf({ tenantId: "007", subject: { type: "user", id: "alice" } }),
		).toEqual([]);
	});

	test("a one-member page transfers only the page and lookahead for long BMP IDs", async () => {
		const db = await createSeededDb("tenant-column");
		const group = { type: "team", id: "empty_team" };
		const ids = Array.from({ length: 80 }, (_, i) => "界".repeat(98) + String(i).padStart(2, "0"));
		ids.push(
			"a".repeat(128),
			"é".repeat(128),
			"界".repeat(128),
			"😀".repeat(64),
			"😀".repeat(60) + "a".repeat(8),
		);
		for (const id of ids)
			await sqlRun(db, "INSERT INTO team_member VALUES (?, 'empty_team', ?)", [tenantA, id]);
		const transfers: number[] = [];
		const executor = trackingExecutor(db, (_, rows) => transfers.push(rows));
		const directory = createSqliteTeamDirectory({ executor });
		const page = await directory.membersOf({ tenantId: tenantA, group, limit: 1 });
		expect(page.members).toEqual([{ type: "user", id: "a".repeat(128) }]);
		expect(transfers).toEqual([2]);
		expect((await traverseMembers(directory, tenantA, group, 100)).ids).toEqual(binaryOrder(ids));
	});

	test("rejects short and oversized ill-formed UTF-8 beyond the page and lookahead", async () => {
		const prefixZ = new Uint8Array(65).fill(0x7a);
		const invalidSamples: readonly Uint8Array[] = [
			new Uint8Array([0xff]),
			new Uint8Array([0xc3]),
			new Uint8Array([0x80]),
			new Uint8Array([0xc0, 0x81]),
			new Uint8Array([...prefixZ, 0xc0, ...new Uint8Array(128).fill(0x80)]),
			new Uint8Array([0xc0, ...new Uint8Array(128).fill(0x80)]),
			new Uint8Array(Array.from({ length: 128 }, () => [0xc0, 0x80]).flat()),
			new Uint8Array(Array.from({ length: 65 }, () => [0xf5, 0x80, 0x80, 0x80]).flat()),
			new Uint8Array(Array.from({ length: 65 }, () => [0xed, 0xa0, 0x80]).flat()),
			new Uint8Array([0xc0, ...new Uint8Array(512).fill(0x80)]),
		];
		for (const bytes of invalidSamples) {
			const db = await createSeededDb("tenant-column");
			const directory = createSqliteTeamDirectory({ executor: db });
			const input = { tenantId: tenantA, group: design, limit: 1 };
			const page = await directory.membersOf(input);
			await sqlRun(db, "INSERT INTO team_member VALUES (?, 'design', CAST(? AS TEXT))", [
				tenantA,
				bytes,
			]);
			await rejectsWith(directory.membersOf(input), "TEAM_RECORD_INVALID");
			await rejectsWith(
				directory.membersOf({ ...input, cursor: page.nextCursor as string }),
				"TEAM_RECORD_INVALID",
			);
		}
	});

	test("ignores an application table named pragma_encoding", async () => {
		const db = await createSeededDb("tenant-column");
		const directory = createSqliteTeamDirectory({ executor: db });
		const before = await directory.membersOf({ tenantId: tenantA, group: design, limit: 10 });
		await sqlRun(db, "CREATE TABLE pragma_encoding (note TEXT)");
		await sqlRun(db, "INSERT INTO pragma_encoding VALUES ('shadow')");
		const after = await directory.membersOf({ tenantId: tenantA, group: design, limit: 10 });
		expect(after).toEqual(before);
	});

	test("fails closed on continuation pages when a malformed membership (NULL, REAL, BLOB, empty, oversized) exists", async () => {
		const db = openMemoryDb();
		const executor = db;
		await sqlRun(db, "CREATE TABLE team (tenant_id TEXT NOT NULL, id TEXT NOT NULL)");
		await sqlRun(
			db,
			"CREATE TABLE team_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id)",
		);
		await sqlRun(db, "INSERT INTO team VALUES (?, 'design')", [tenantA]);
		await sqlRun(db, "INSERT INTO team_member VALUES (?, 'design', 'alice')", [tenantA]);
		await sqlRun(db, "INSERT INTO team_member VALUES (?, 'design', 'bob')", [tenantA]);
		const directory = createSqliteTeamDirectory({ executor });

		const page1 = await directory.membersOf({ tenantId: tenantA, group: design, limit: 1 });
		expect(page1.members.map((m) => m.id)).toEqual(["alice"]);
		expect(page1.nextCursor).toBe("alice");
		const cursor = page1.nextCursor;
		if (cursor === undefined) throw new Error("expected nextCursor");

		for (const bad of [
			null,
			3.14,
			new TextEncoder().encode("charlie"),
			"",
			"z".repeat(129),
			"a\0b",
			"界".repeat(129),
			"é".repeat(129),
			`${"😀".repeat(64)}a`,
			// 65 emoji = 65 SQLite code points, but 130 UTF-16 code units (> 128).
			"😀".repeat(65),
			// Embedded NUL truncates SQLite's text length(), but UTF-16 length is 129 (> 128).
			`a\u0000${"b".repeat(127)}`,
		] as const) {
			await sqlRun(db, "INSERT INTO team_member VALUES (?, 'design', ?)", [tenantA, bad]);
			await rejectsWith(
				directory.membersOf({ tenantId: tenantA, group: design, limit: 1 }),
				"TEAM_RECORD_INVALID",
			);
			await rejectsWith(
				directory.membersOf({
					tenantId: tenantA,
					group: design,
					limit: 1,
					cursor,
				}),
				"TEAM_RECORD_INVALID",
			);
			if (bad === null) {
				await sqlRun(db, "DELETE FROM team_member WHERE user_id IS NULL");
			} else {
				await sqlRun(
					db,
					"DELETE FROM team_member WHERE user_id = ? AND typeof(user_id) = typeof(?)",
					[bad, bad],
				);
			}
		}

		// A valid 100-character multi-byte BMP ID (>128 UTF-8 bytes, 100 UTF-16 units) stays valid
		// and sorts in exact COLLATE BINARY order.
		const validBmp = "あ".repeat(100);
		await sqlRun(db, "INSERT INTO team_member VALUES (?, 'design', ?)", [tenantA, validBmp]);
		const pageWithBmp = await directory.membersOf({
			tenantId: tenantA,
			group: design,
			limit: 10,
			cursor,
		});
		expect(pageWithBmp).toEqual({
			members: [
				{ type: "user", id: "bob" },
				{ type: "user", id: validBmp },
			],
			exhausted: true,
		});
		await sqlRun(db, "DELETE FROM team_member WHERE user_id = ?", [validBmp]);

		// After removing malformed rows, continuation succeeds normally.
		const page2 = await directory.membersOf({
			tenantId: tenantA,
			group: design,
			limit: 1,
			cursor,
		});
		expect(page2).toEqual({ members: [{ type: "user", id: "bob" }], exhausted: true });
	});

	test("unrelated physical subject_id column cannot perturb membersOf ordering or skip members", async () => {
		const db = openMemoryDb();
		const executor = db;
		await sqlRun(db, "CREATE TABLE team (tenant_id TEXT NOT NULL, id TEXT NOT NULL)");
		await sqlRun(
			db,
			"CREATE TABLE team_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL, subject_id TEXT)",
		);
		await sqlRun(db, "INSERT INTO team VALUES (?, 'design')", [tenantA]);
		await sqlRun(db, "INSERT INTO team_member VALUES (?, 'design', 'alice', 'non-null')", [
			tenantA,
		]);
		await sqlRun(db, "INSERT INTO team_member VALUES (?, 'design', 'zoe', NULL)", [tenantA]);
		const directory = createSqliteTeamDirectory({ executor });
		const page1 = await directory.membersOf({ tenantId: tenantA, group: design, limit: 1 });
		expect(page1).toEqual({
			members: [{ type: "user", id: "alice" }],
			nextCursor: "alice",
			exhausted: false,
		});
		const page2 = await directory.membersOf({
			tenantId: tenantA,
			group: design,
			limit: 1,
			cursor: page1.nextCursor as string,
		});
		expect(page2).toEqual({
			members: [{ type: "user", id: "zoe" }],
			exhausted: true,
		});
	});

	test("uses indexes instead of scanning team or team_member tables on hot lookups", async () => {
		for (const mode of ["tenant-column", "globally-unique"] as const) {
			const db = openMemoryDb();
			await sqlRun(
				db,
				"CREATE TABLE team (tenant_id TEXT NOT NULL, id TEXT PRIMARY KEY, UNIQUE (tenant_id, id))",
			);
			if (mode === "tenant-column") {
				await sqlRun(
					db,
					"CREATE TABLE team_member (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (team_id, user_id))",
				);
				await sqlRun(db, "CREATE INDEX team_member_user_idx ON team_member (tenant_id, user_id)");
			} else {
				await sqlRun(
					db,
					"CREATE TABLE team_member (team_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (team_id, user_id))",
				);
				await sqlRun(db, "CREATE INDEX team_member_user_idx ON team_member (user_id)");
			}
			const plans: string[] = [];
			const base = db;
			const directory = directoryFor(
				{
					async query(sql, values) {
						const rows = await sqlAll<{ detail: string }>(
							db,
							`EXPLAIN QUERY PLAN ${sql}`,
							...(values ?? []),
						);
						plans.push(rows.map((row) => row.detail).join(" | "));
						return base.query(sql, values);
					},
					transaction(options, op) {
						return base.transaction(options, op);
					},
				},
				mode,
			);
			await directory.teamsOf({ tenantId: tenantA, subject: { type: "user", id: "alice" } });
			await directory.membersOf({ tenantId: tenantA, group: design, limit: 10 });
			await directory.teamExists({ tenantId: tenantA, team: design });
			expect(plans).toHaveLength(3);
			for (const plan of plans) {
				expect(plan).not.toContain("SCAN team ");
				expect(plan).not.toContain("SCAN membership");
				expect(plan).toContain("SEARCH ");
			}
		}
	});

	test("supports unqualified team_members or colliding CTE table names and bigint-returning executors", async () => {
		for (const tableName of ["team_members", "rolebook_members_cte"] as const) {
			const db = openMemoryDb();
			const base = db;
			await sqlRun(db, "CREATE TABLE team (tenant_id TEXT NOT NULL, id TEXT NOT NULL)");
			await sqlRun(
				db,
				`CREATE TABLE "${tableName}" (tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL)`,
			);
			await sqlRun(db, "INSERT INTO team VALUES (?, 'design')", [tenantA]);
			await sqlRun(db, `INSERT INTO "${tableName}" VALUES (?, 'design', 'alice')`, [tenantA]);
			await sqlRun(db, `INSERT INTO "${tableName}" VALUES (?, 'design', 'bob')`, [tenantA]);
			const bigintExecutor: ParameterizedSqliteExecutor = {
				async query(sql, values) {
					const res = await base.query<Record<string, unknown>>(sql, values);
					return {
						rowCount: res.rowCount,
						rows: res.rows.map((row) =>
							Object.fromEntries(
								Object.entries(row).map(([k, v]) => [k, typeof v === "number" ? BigInt(v) : v]),
							),
						) as never,
					};
				},
				transaction(options, op) {
					return base.transaction(options, op);
				},
			};
			const directory = createSqliteTeamDirectory({
				executor: bigintExecutor,
				tables: {
					team: { table: ["main", "team"], idColumn: "id", tenantColumn: "tenant_id" },
					member: {
						table: tableName,
						teamIdColumn: "team_id",
						subjectIdColumn: "user_id",
						tenantColumn: "tenant_id",
					},
				},
			});
			const page = await directory.membersOf({ tenantId: tenantA, group: design, limit: 10 });
			expect(page).toEqual({
				members: [
					{ type: "user", id: "alice" },
					{ type: "user", id: "bob" },
				],
				exhausted: true,
			});
		}
	});

	test("works end-to-end with the worker-backed SqliteQueryExecutor", async () => {
		const dir = await mkdtemp(join(tmpdir(), "rolebook-teams-sqlite-"));
		tempDirs.push(dir);
		const filename = join(dir, "teams.db");
		const seedDb = createBunSqliteExecutor(filename);
		try {
			await createSeededDb("tenant-column", seedDb);
		} finally {
			await seedDb.close();
		}
		const executor = createBunSqliteQueryExecutor({ filename });
		try {
			const directory = createSqliteTeamDirectory({ executor });
			await expectMembersConsistentWithTeamsOf(directory);
			expect(await directory.teamExists({ tenantId: tenantA, team: design })).toBe(true);
			expect(await directory.teamExists({ tenantId: tenantB, team: design })).toBe(false);
		} finally {
			await executor.close();
		}
	});
});
