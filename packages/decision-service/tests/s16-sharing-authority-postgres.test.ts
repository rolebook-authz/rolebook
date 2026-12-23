// Qualifies the PostgreSQL Sharing authority provider against real Sharing tables, built by the real
// `@rolebook/sharing-postgres` migrations (tests/fixtures/sharing-authority-contract.ts), and checks
// that every executor that package ships gives the same answers. postgres.js serializes a parameter
// by the type PostgreSQL describes for it, where pg and PGlite pass text unchanged, so the provider's
// statements also run through PGlite with the installed postgres.js serializers. The pg and
// postgres.js cases need a server and skip without ROLEBOOK_POSTGRES_TEST_URL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { postgresTestUrl } from "./fixtures/postgres-gate.js";
import {
	decode,
	loadInput,
	runSharingAuthorityContract,
} from "./fixtures/sharing-authority-contract.js";
import {
	openPostgres,
	type PostgresDatabase,
	type PostgresDriver,
	postgresJsSerializers,
} from "./fixtures/sharing-authority-engines.js";
import { sharingAuthorityQualification } from "./fixtures/sharing-authority-suite.js";

sharingAuthorityQualification("PostgreSQL", openPostgres);

/** The load's clock is pinned to this instant by rewriting the one `clock_timestamp()` read. */
const NOW = "2026-12-02T10:00:00.123456Z";
const project = (id: string) => ({ type: "project", id });
const user = (id: string) => ({ type: "user", id });
const team = (id: string) => ({ type: "team", id });
/** A group id that a second JSON encoding, or a missing one, would change. */
const QUOTED = `o"p\\s ['é']`;

const DRIVERS: readonly PostgresDriver[] = [
	"PGlite",
	"PGlite with postgres.js serializers",
	"pg",
	"postgres.js",
];

for (const driver of DRIVERS) {
	const server = driver === "pg" || driver === "postgres.js";
	(server && postgresTestUrl === undefined ? describe.skip : describe)(
		`Sharing authority provider through ${driver}`,
		() => {
			let database: PostgresDatabase;

			const addMember = (
				projectId: string,
				subject: { readonly type: string; readonly id: string },
				role: string,
				expiresAt: string | null,
			) =>
				database.exec(
					`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ('tenant-acme', $1, $2, $3, $4, '2000-01-01T00:00:00Z', 'user', 'seed', $5)`,
					[projectId, subject.type, subject.id, role, expiresAt],
				);
			const addUser = (
				id: string,
				groups: readonly string[],
				expiresAt: string | null,
				eligible = true,
			) =>
				database.exec(
					`INSERT INTO ${database.schema}.identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at) VALUES ('tenant-acme', 'user', $1, $4, 1, '[]', $2, '{}', $3)`,
					[id, JSON.stringify(groups.map(team)), expiresAt, eligible],
				);
			/** Loads at `NOW`, and returns the assignments of a complete document or the refusal. */
			const loadAtNow = async (userId: string, projectId: string) => {
				let rewrites = 0;
				const provider = database.rewritten((sql) => {
					if (!sql.includes("clock_timestamp()")) return sql;
					rewrites += 1;
					return sql.replace("clock_timestamp()", `'${NOW}'::timestamptz`);
				});
				const result = await provider.load(loadInput("acme", user(userId), project(projectId)));
				expect(rewrites).toBe(1);
				if (result.kind !== "complete") return result.kind;
				const document = decode(result);
				expect(document?.["observedAtMs"]).toBe(Date.parse(NOW));
				return document?.binding.assignments;
			};
			const held = (
				subject: { readonly type: string; readonly id: string },
				role: string,
				id: string,
			) => ({ subject, role, scope: { resource: project(id), appliesTo: "self" } });

			beforeAll(async () => {
				database = await openPostgres(driver);
				// A deny 500 microseconds after the load's instant, in the same millisecond: still live.
				await addMember("p2", user("frank"), "blocked", "2026-12-02T10:00:00.123956Z");
				// An editor membership of frank's team expiring exactly at the load's instant: expired.
				await addMember("p2", team("ops"), "editor", NOW);
				// Projections expiring at the load's instant and one microsecond after it.
				await addUser("hank", [], NOW);
				await addUser("iris", ["design"], "2026-12-02T10:00:00.123457Z");
				await addUser("jack", [], NOW, false);
				// A resource with an owner and no memberships.
				await database.exec(
					`INSERT INTO ${database.schema}.project (tenant_id, id, version, title, archived, priority) VALUES ('tenant-acme', 'empty', '1', 'Empty', false, 0)`,
				);
				await database.exec(
					"INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES ('tenant-acme', 'empty', 'user', 'bob', '2000-01-01T00:00:00Z', 'user', 'seed')",
				);
				// A subject whose holder list is itself and three groups, each with its own membership.
				await addUser("gina", ["ops", "design", QUOTED], null);
				await addMember("p1", user("gina"), "viewer", null);
				await addMember("p1", team(QUOTED), "blocked", null);
			}, 60_000);
			afterAll(async () => {
				await database.close();
			});

			test("meets every clause of the contract", async () => {
				expect(await runSharingAuthorityContract(database)).toEqual([]);
			}, 60_000);

			test("a deny expiring later in the same millisecond is served; a grant expiring at the instant is not", async () => {
				expect(await loadAtNow("frank", "p2")).toEqual([
					held(user("frank"), "project_blocked", "p2"),
				]);
			});

			test("a projection is stale from its exact expiry, and not one microsecond earlier", async () => {
				expect(await loadAtNow("hank", "p2")).toBe("unavailable");
				expect(await loadAtNow("iris", "p2")).toEqual([
					held(team("design"), "project_blocked", "p2"),
				]);
			});

			test("an ineligible projection is stale from its exact expiry, not confirmed absence", async () => {
				expect(await loadAtNow("jack", "p2")).toBe("unavailable");
			});

			// With no membership to match, PostgreSQL can answer the membership query without reading the
			// holder list, so nothing but the expiry check refuses this load. With statistics it chose
			// such a plan when this was written; the expected results do not depend on it.
			test("a projection is stale from its exact expiry on a resource without memberships", async () => {
				await database.exec("ANALYZE project_rolebook_member");
				expect(await loadAtNow("gina", "empty")).toEqual([]);
				expect(await loadAtNow("hank", "empty")).toBe("unavailable");
			});

			test("memberships of the subject and of each of its groups are all matched", async () => {
				expect(await loadAtNow("gina", "p1")).toEqual([
					held(team("design"), "project_viewer", "p1"),
					held(team(QUOTED), "project_blocked", "p1"),
					held(team("ops"), "project_editor", "p1"),
					held(user("gina"), "project_viewer", "p1"),
				]);
			});
		},
	);
}

test("every parameter the provider binds is text, which postgres.js sends unchanged", async () => {
	// Why the declared types matter: the driver changes a string bound as either of these.
	expect(postgresJsSerializers[1184]?.(NOW)).toBe("2026-12-02T10:00:00.123Z");
	expect(postgresJsSerializers[3802]?.("[]")).toBe('"[]"');
	const database = await openPostgres();
	try {
		const statements: string[] = [];
		const provider = database.rewritten((sql) => {
			if (sql.includes("$1")) statements.push(sql);
			return sql;
		});
		expect((await provider.load(loadInput("acme", user("alice"), project("p1")))).kind).toBe(
			"complete",
		);
		// The enrollment probe, the resource row, the projection, the owner and the members.
		expect(statements).toHaveLength(5);
		for (const [index, sql] of statements.entries())
			await database.exec(`PREPARE statement_${index} AS ${sql}`);
		const prepared = await database.query(
			"SELECT DISTINCT unnest(parameter_types)::text AS type FROM pg_prepared_statements WHERE name LIKE 'statement_%'",
		);
		expect(prepared).toEqual([{ type: "text" }]);
	} finally {
		await database.close();
	}
}, 60_000);
