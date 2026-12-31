import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { createBetterAuthTeamDirectory } from "../src/better-auth.js";
import { TeamDirectoryError } from "../src/index.js";
import { createSqlTeamDirectory } from "../src/sql.js";
import {
	binaryOrder,
	expectCanonicalIdentities,
	expectMemberIdBoundaries,
	expectMembersConsistentWithTeamsOf,
	seedMembersWorld,
	traverseMembers,
} from "./members-of-world.js";
import {
	createTeamSchema,
	pgliteDatabases,
	pgliteExecutor,
	postgresTeamsStack,
	sqlTablesIn,
	type TeamStore,
	tenantA,
	tenantB,
} from "./support.js";

/* ROLEBOOK-33 P7: TeamMemberDirectory.membersOf over the SQL and Better Auth team tables. */

async function closePgliteDatabases(): Promise<void> {
	await Promise.all(pgliteDatabases.splice(0).map((database) => database.close()));
}

afterEach(closePgliteDatabases);
afterAll(closePgliteDatabases);

const design = { type: "team", id: "design" } as const;

async function seeded(store: TeamStore) {
	const db = new PGlite();
	pgliteDatabases.push(db);
	await createTeamSchema(db, store);
	await seedMembersWorld(db, store);
	return { db, directory: postgresTeamsStack(db, store).directory };
}

async function rejectsWith(call: Promise<unknown>, code: string): Promise<void> {
	await expect(call).rejects.toBeInstanceOf(TeamDirectoryError);
	await expect(call).rejects.toMatchObject({ name: "TeamDirectoryError", code });
}

for (const store of ["sql", "better-auth"] as const) {
	describe(`membersOf with the ${store} directory`, () => {
		test("pages direct members in binary order, exactly once, consistent with teamsOf (A9, A10)", async () => {
			const { directory } = await seeded(store);
			await expectMembersConsistentWithTeamsOf(directory);
			const { ids, pages } = await traverseMembers(directory, tenantA, design, 5);
			expect(pages.map((page) => [page.members.length, page.exhausted])).toEqual([
				[5, false],
				[5, false],
				[3, true],
			]);
			// A member whose ID names a team is an individual; teams are never expanded.
			expect(ids).toContain("marketing");
			// carol is in marketing only.
			expect(ids).not.toContain("carol");
			expect(ids).toEqual(binaryOrder(ids));
			// Binary, not linguistic, order: "Bob" before "alice".
			expect(ids.indexOf("Bob")).toBeGreaterThanOrEqual(0);
			expect(ids.indexOf("Bob")).toBeLessThan(ids.indexOf("alice"));
		});

		test("answers an empty exhausted page for a team it cannot have members of", async () => {
			const { directory } = await seeded(store);
			const empty = { members: [], exhausted: true };
			for (const [tenantId, group] of [
				[tenantA, { type: "team", id: "missing" }],
				// research exists only in tenant_b.
				[tenantA, { type: "team", id: "research" }],
				[tenantB, design],
				[tenantA, { type: "user", id: "design" }],
				[tenantA, { type: "team", id: "" }],
				[tenantA, { type: "team", id: "d".repeat(129) }],
				["", design],
				["tenant_unknown", design],
			] as const)
				await expect(directory.membersOf({ tenantId, group, limit: 10 })).resolves.toEqual(empty);
		});

		test("rejects an invalid limit and an invalid cursor before any query", async () => {
			const queries: string[] = [];
			const db = new PGlite();
			pgliteDatabases.push(db);
			await createTeamSchema(db, store);
			const directory = postgresTeamsStack(db, store, (sql) => queries.push(sql)).directory;
			for (const limit of [0, 101, 1.5, -1, Number.NaN, "10" as never])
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
			const { db, directory } = await seeded(store);
			for (const [tenantId, id] of [
				[`${tenantA}' OR '1'='1`, "design"],
				[tenantA, "design' OR '1'='1"],
				[tenantA, 'design"; DROP TABLE team; --'],
			] as const)
				await expect(
					directory.membersOf({ tenantId, group: { type: "team", id }, limit: 100 }),
				).resolves.toEqual({ members: [], exhausted: true });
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
			// The tables are intact.
			const table = store === "sql" ? "app.team_member" : 'app."teamMember"';
			const count = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
			expect(count.rows[0]?.n).toBeGreaterThan(0);
		});

		test("validates the entire team on first and continuation pages", async () => {
			const db = new PGlite();
			pgliteDatabases.push(db);
			await createTeamSchema(db, store);
			await expectMemberIdBoundaries(db, postgresTeamsStack(db, store).directory, store);
		});
	});
}

describe("membersOf canonical identities (S33-2)", () => {
	test("integer, uuid and text IDs: one canonical text identity for members and for the team", async () => {
		const db = new PGlite();
		pgliteDatabases.push(db);
		await db.query("CREATE SCHEMA typed");
		const executor = pgliteExecutor(db);
		await expectCanonicalIdentities(
			db,
			(tables) => createSqlTeamDirectory({ executor, tables }),
			"typed",
		);
	});
});

test("membersOf rejects embedded NUL even if a custom executor returns it", async () => {
	const directory = createSqlTeamDirectory({
		executor: {
			query: async () => ({ rows: [{ subject_id: "a\0b" } as never], rowCount: 1 }),
			transaction: async () => {
				throw new Error("unexpected transaction");
			},
		},
	});
	await rejectsWith(
		directory.membersOf({ tenantId: tenantA, group: design, limit: 1 }),
		"TEAM_RECORD_INVALID",
	);
});

describe("membersOf tenant isolation", () => {
	test("tenants sharing a team ID never see each other's members (A9)", async () => {
		const db = new PGlite();
		pgliteDatabases.push(db);
		for (const statement of [
			"CREATE SCHEMA app",
			"CREATE TABLE app.team (tenant_id text NOT NULL, id text NOT NULL, PRIMARY KEY (tenant_id, id))",
			"CREATE TABLE app.team_member (tenant_id text NOT NULL, team_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (tenant_id, team_id, user_id))",
		])
			await db.query(statement);
		await db.query("INSERT INTO app.team VALUES ($1, 'eng'), ($2, 'eng')", [tenantA, tenantB]);
		await db.query(
			"INSERT INTO app.team_member VALUES ($1, 'eng', 'ann'), ($2, 'eng', 'ben'), ($2, 'eng', 'cat'), ($3, 'eng', 'dan')",
			// `dan`'s row names a tenant with no `eng` team: the membership tenant must match.
			[tenantA, tenantB, "tenant_c"],
		);
		const directory = createSqlTeamDirectory({
			executor: pgliteExecutor(db),
			tables: sqlTablesIn("app"),
		});
		const eng = { type: "team", id: "eng" } as const;
		expect((await traverseMembers(directory, tenantA, eng, 1)).ids).toEqual(["ann"]);
		expect((await traverseMembers(directory, tenantB, eng, 1)).ids).toEqual(["ben", "cat"]);
		expect((await traverseMembers(directory, "tenant_c", eng, 1)).ids).toEqual([]);
		await db.query("INSERT INTO app.team_member VALUES ($1, 'eng', '')", [tenantB]);
		expect((await traverseMembers(directory, tenantA, eng, 1)).ids).toEqual(["ann"]);
		await rejectsWith(
			directory.membersOf({ tenantId: tenantB, group: eng, limit: 1 }),
			"TEAM_RECORD_INVALID",
		);
		for (const [tenantId, user, teams] of [
			[tenantA, "ann", ["eng"]],
			[tenantA, "ben", []],
			[tenantB, "ben", ["eng"]],
			[tenantB, "ann", []],
		] as const)
			expect(
				(await directory.teamsOf({ tenantId, subject: { type: "user", id: user } })).map(
					(team) => team.id,
				),
			).toEqual([...teams]);
	});

	test("only the exact team ID matches, as for teamExists, on a case-insensitive column", async () => {
		const db = new PGlite({ extensions: { citext } });
		pgliteDatabases.push(db);
		for (const statement of [
			"CREATE EXTENSION citext",
			"CREATE SCHEMA app",
			"CREATE TABLE app.team (tenant_id text NOT NULL, id citext PRIMARY KEY)",
			"CREATE TABLE app.team_member (tenant_id text NOT NULL, team_id citext NOT NULL, user_id citext NOT NULL)",
		])
			await db.query(statement);
		await db.query("INSERT INTO app.team VALUES ($1, 'Design')", [tenantA]);
		await db.query(
			"INSERT INTO app.team_member VALUES ($1, 'Design', 'Zed'), ($1, 'Design', 'amy')",
			[tenantA],
		);
		const directory = createSqlTeamDirectory({
			executor: pgliteExecutor(db),
			tables: sqlTablesIn("app"),
		});
		await expect(
			directory.membersOf({ tenantId: tenantA, group: { type: "team", id: "design" }, limit: 10 }),
		).resolves.toEqual({ members: [], exhausted: true });
		const listed = await traverseMembers(directory, tenantA, { type: "team", id: "Design" }, 1);
		// Binary order: upper case sorts before lower case.
		expect(listed.ids).toEqual(["Zed", "amy"]);
	});

	test("the Better Auth directory is a TeamMemberDirectory scoped by organization", async () => {
		const db = new PGlite();
		pgliteDatabases.push(db);
		await createTeamSchema(db, "better-auth");
		await seedMembersWorld(db, "better-auth");
		const directory = createBetterAuthTeamDirectory({
			executor: pgliteExecutor(db),
			schema: "app",
		});
		const research = { type: "team", id: "research" } as const;
		expect((await traverseMembers(directory, tenantA, research, 100)).ids).toEqual([]);
		expect((await traverseMembers(directory, tenantB, research, 100)).ids.length).toBeGreaterThan(
			0,
		);
	});
});
