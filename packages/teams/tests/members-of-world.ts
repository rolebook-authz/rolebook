import { expect } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import type { TeamDirectory, TeamMemberDirectory, TeamMembersPage } from "../src/index.js";
import {
	addTeamMemberSql,
	removeTeamMemberSql,
	type SqlRunner,
	type TeamStore,
	tenantA,
	tenantB,
} from "./support.js";

/*
 * The seeded world of the membersOf() tests, shared by the PGlite and real-PostgreSQL suites.
 * createTeamSchema() has already created `design` and `marketing` in tenant_a and `research` in
 * tenant_b. Subject IDs include quotes, SQL fragments, mixed case and non-ASCII text, so ordering
 * and parameter binding are exercised with values that would break concatenated SQL.
 */

export const memberIds: readonly string[] = Object.freeze([
	"alice",
	"bob",
	"Bob",
	"carol",
	"o'brien",
	'x"; DROP TABLE team_member; --',
	"' OR '1'='1",
	"é-user",
	"z",
	"_under",
	"0007",
	...Array.from({ length: 12 }, (_, index) => `u${String(index).padStart(2, "0")}`),
]);

/** Deterministic team memberships: each subject joins the teams its index selects. */
export function seededMemberships(): readonly (readonly [string, string, string])[] {
	const rows: (readonly [string, string, string])[] = [];
	for (const [index, id] of memberIds.entries()) {
		if (index % 2 === 0) rows.push([tenantA, "design", id]);
		if (index % 3 === 0) rows.push([tenantA, "marketing", id]);
		if (index % 4 === 1) rows.push([tenantB, "research", id]);
	}
	// A member whose ID is a team's ID is still an individual of the directory's subject type, and
	// `marketing`'s members are never expanded into `design`.
	rows.push([tenantA, "design", "marketing"]);
	return Object.freeze(rows);
}

export async function seedMembersWorld(
	runner: SqlRunner,
	store: TeamStore,
	schema = "app",
): Promise<void> {
	for (const [tenantId, team, user] of seededMemberships())
		await addTeamMemberSql(
			runner,
			store,
			{ type: "team", id: team },
			{ type: "user", id: user },
			tenantId,
			schema,
		);
	if (store === "better-auth") {
		// Better Auth's teamMember has no unique (teamId, userId): a duplicated pair is one member.
		await runner.query(
			`INSERT INTO "${schema}"."teamMember" ("id", "teamId", "userId") VALUES ('duplicate', 'design', 'alice')`,
		);
	}
}

/** The same team-wide validity checks on PGlite and a live PostgreSQL server. */
export async function expectMemberIdBoundaries(
	runner: SqlRunner,
	directory: TeamMemberDirectory,
	store: TeamStore,
	schema = "app",
): Promise<void> {
	const group = { type: "team", id: "design" };
	const input = { tenantId: tenantA, group, limit: 1 };
	const add = (id: string) =>
		addTeamMemberSql(runner, store, group, { type: "user", id }, tenantA, schema);
	const ids = [
		"alice",
		"bob",
		"😀".repeat(64),
		"😀".repeat(60) + "a".repeat(8),
		"界".repeat(128),
		"é".repeat(128),
	];
	for (const id of ids) await add(id);
	expect((await traverseMembers(directory, tenantA, group, 1)).ids).toEqual(binaryOrder(ids));
	// PostgreSQL rejects embedded NUL when constructing a text value, before it can be stored.
	await expect(runner.query("SELECT 'a' || chr(0) || 'b'")).rejects.toThrow();
	for (const id of [
		"",
		"z".repeat(129),
		"😀".repeat(65),
		`${"😀".repeat(64)}a`,
		"界".repeat(129),
	]) {
		await add(id);
		for (const page of [
			input,
			{ ...input, cursor: "alice" },
			{ ...input, cursor: "😀".repeat(64) },
		])
			await expect(directory.membersOf(page)).rejects.toMatchObject({
				code: "TEAM_RECORD_INVALID",
			});
		await removeTeamMemberSql(runner, store, group, { type: "user", id }, schema);
	}
}

/** Byte order of the UTF-8 encodings: what PostgreSQL's "C" collation compares. */
export function binaryOrder(ids: readonly string[]): readonly string[] {
	return [...ids].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

export async function traverseMembers(
	directory: TeamMemberDirectory,
	tenantId: string,
	group: ResourceRef,
	limit: number,
): Promise<{ readonly ids: readonly string[]; readonly pages: readonly TeamMembersPage[] }> {
	const pages: TeamMembersPage[] = [];
	let cursor: string | undefined;
	for (let calls = 0; calls < 500; calls += 1) {
		const page = await directory.membersOf({
			tenantId,
			group,
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		pages.push(page);
		expect(page.members.length).toBeLessThanOrEqual(limit);
		expect(Object.isFrozen(page)).toBe(true);
		for (const member of page.members) expect(member.type).toBe("user");
		if (page.exhausted) {
			expect(page.nextCursor).toBeUndefined();
			break;
		}
		expect(page.members.length).toBe(limit);
		expect(page.nextCursor).toBe(page.members.at(-1)?.id);
		cursor = page.nextCursor;
	}
	return { ids: pages.flatMap((page) => page.members.map((member) => member.id)), pages };
}

/** A team table and a membership table of one ID column type, in `schema`. */
function typedTables(schema: string, prefix: string) {
	return Object.freeze({
		team: Object.freeze({
			table: [schema, `${prefix}_team`],
			idColumn: "id",
			tenantColumn: "tenant_id",
		}),
		member: Object.freeze({
			table: [schema, `${prefix}_member`],
			teamIdColumn: "team_id",
			subjectIdColumn: "user_id",
			tenantColumn: "tenant_id",
		}),
	});
}

/**
 * S33-2: one canonical text identity per team and member. Each column type is listed by the text
 * PostgreSQL prints for it (`::text`), deduplicated before the limit, in binary order, at limit 1
 * and 100. The team argument matches only that canonical text, so an alias of an existing team
 * (`007` for `7`, an upper-case UUID, another case of a citext ID) is an empty exhausted page.
 */
export async function expectCanonicalIdentities(
	runner: SqlRunner,
	directoryFor: (tables: ReturnType<typeof typedTables>) => TeamDirectory & TeamMemberDirectory,
	schema: string,
): Promise<void> {
	const empty = { members: [], exhausted: true };
	const cases = [
		{
			prefix: "int",
			type: "integer",
			team: "7",
			aliases: ["007", "+7", " 7"],
			rows: ["7", "42", "10", "42", "7"],
			canonical: ["10", "42", "7"],
		},
		{
			prefix: "uuid",
			type: "uuid",
			team: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
			aliases: ["A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11", "{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}"],
			rows: [
				"B1EEBC99-9C0B-4EF8-BB6D-6BB9BD380A12",
				"b1eebc99-9c0b-4ef8-bb6d-6bb9bd380a12",
				"01eebc99-9c0b-4ef8-bb6d-6bb9bd380a13",
			],
			canonical: ["01eebc99-9c0b-4ef8-bb6d-6bb9bd380a13", "b1eebc99-9c0b-4ef8-bb6d-6bb9bd380a12"],
		},
		{
			prefix: "text",
			type: "text",
			team: "Design",
			// "design" is a separate team here, checked below.
			aliases: ["DESIGN", "Design ", "Design​"],
			// Case variants and both Unicode normalization forms of "é" are distinct identities.
			rows: ["bob", "Bob", "é", "é", "bob", "Design"],
			canonical: binaryOrder(["bob", "Bob", "é", "é", "Design"]),
		},
	] as const;
	for (const { prefix, type, team, aliases, rows, canonical } of cases) {
		const qualified = (name: string) => `"${schema}"."${prefix}_${name}"`;
		await runner.query(
			`CREATE TABLE ${qualified("team")} (tenant_id text NOT NULL, id ${type} PRIMARY KEY)`,
		);
		// No uniqueness on memberships: duplicated rows are one member.
		await runner.query(
			`CREATE TABLE ${qualified("member")} (tenant_id text NOT NULL, team_id ${type} NOT NULL, user_id ${type} NOT NULL)`,
		);
		await runner.query(`INSERT INTO ${qualified("team")} VALUES ($1, $2)`, [tenantA, team]);
		if (type === "text")
			// Another team whose ID differs only in case, with its own member.
			await runner.query(`INSERT INTO ${qualified("team")} VALUES ($1, 'design')`, [tenantA]);
		for (const user of rows)
			await runner.query(`INSERT INTO ${qualified("member")} VALUES ($1, $2, $3)`, [
				tenantA,
				team,
				user,
			]);
		if (type === "text")
			await runner.query(`INSERT INTO ${qualified("member")} VALUES ($1, 'design', 'other')`, [
				tenantA,
			]);
		const directory = directoryFor(typedTables(schema, prefix));
		const group = { type: "team", id: team };
		for (const limit of [1, 100])
			expect((await traverseMembers(directory, tenantA, group, limit)).ids).toEqual([...canonical]);
		for (const alias of aliases)
			await expect(
				directory.membersOf({ tenantId: tenantA, group: { type: "team", id: alias }, limit: 10 }),
			).resolves.toEqual(empty);
		await expect(
			directory.membersOf({ tenantId: tenantA, group: { type: "user", id: team }, limit: 10 }),
		).resolves.toEqual(empty);
		// R13 over canonical identities: each listed member's teams name this team by its canonical
		// text, and only under that spelling.
		for (const member of canonical) {
			const teams = await directory.teamsOf({
				tenantId: tenantA,
				subject: { type: "user", id: member },
			});
			expect(teams.map((each) => each.id)).toContain(team);
		}
		if (type === "text")
			expect(
				(await traverseMembers(directory, tenantA, { type: "team", id: "design" }, 1)).ids,
			).toEqual(["other"]);
	}
}

/**
 * R10, R13 and A9 over the seeded world: ordering, exactly-once paging at limits 1 and 100, and
 * for every subject and team in both tenants, membership of the full traversal exactly when
 * `teamsOf()` reports the team.
 */
export async function expectMembersConsistentWithTeamsOf(
	directory: TeamDirectory & TeamMemberDirectory,
): Promise<void> {
	const teams = ["design", "marketing", "research", "missing"].map((id) => ({ type: "team", id }));
	const subjects = [...memberIds, "marketing", "nobody"];
	for (const tenantId of [tenantA, tenantB]) {
		const traversals = new Map<string, ReadonlySet<string>>();
		for (const team of teams) {
			const one = await traverseMembers(directory, tenantId, team, 1);
			const hundred = await traverseMembers(directory, tenantId, team, 100);
			expect(one.ids).toEqual(hundred.ids);
			expect(new Set(one.ids).size).toBe(one.ids.length);
			expect(one.ids).toEqual(binaryOrder(one.ids));
			const expected = seededMemberships()
				.filter(([tenant, id]) => tenant === tenantId && id === team.id)
				.map(([, , user]) => user);
			expect(one.ids).toEqual(binaryOrder([...new Set(expected)]));
			traversals.set(team.id, new Set(one.ids));
		}
		for (const subject of subjects) {
			const of = await directory.teamsOf({ tenantId, subject: { type: "user", id: subject } });
			for (const team of teams)
				expect([subject, team.id, traversals.get(team.id)?.has(subject)]).toEqual([
					subject,
					team.id,
					of.some((candidate) => candidate.id === team.id),
				]);
		}
	}
}
