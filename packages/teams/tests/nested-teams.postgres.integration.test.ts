/**
 * Nested teams on real PostgreSQL, from public entry points only: a team change that commits while
 * a mutation waits for it decides that mutation, and IDs match exactly on case-insensitive columns.
 * Skips unless ROLEBOOK_POSTGRES_TEST_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	createHierarchyControlMigrations,
	createPgExecutor,
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	hierarchyControlTables,
	type ParameterizedSqlExecutor,
	type PostgresEligibilityFence,
} from "@rolebook/sharing-postgres";
import { Client, Pool } from "pg";
import {
	resolveTeamLineage,
	TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
	TEAM_SET_AUTHORIZATION_FACT,
	withTeamLineage,
	withTeams,
} from "../src/index.js";
import {
	createPostgresTeamFences,
	createPostgresTeamLineageDirectory,
	createSqlTeamDirectory,
	type SqlTeamTables,
} from "../src/sql.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (!url && required)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");
const postgresDescribe = url ? describe : describe.skip;

const user = (id: string): ResourceRef => ({ type: "user", id });
const team = (id: string): ResourceRef => ({ type: "team", id });
const owner = user("owner");
const bob = user("bob");
const mallory = user("mallory");
const doc = { type: "document", id: "doc1" } as const;

const allow = <T extends string>(permission: T) => ({ effect: "allow" as const, permission });
const policy = definePolicy({
	resources: { document: { actions: ["read", "manage"] } },
	roles: {
		owner: { scope: "document", rules: [allow("document:read"), allow("document:manage")] },
		manager: { scope: "document", rules: [allow("document:read"), allow("document:manage")] },
		viewer: { scope: "document", rules: [allow("document:read")] },
		blocked: { scope: "document", rules: [{ effect: "deny", permission: "document:manage" }] },
	},
});

/** The type of every user and tenant ID column on the team tables. */
interface IdColumns {
	readonly name: string;
	readonly type: string;
	readonly prepare: readonly string[];
}
const TEXT: IdColumns = { name: "text", type: "text", prepare: [] };

async function open(columns: IdColumns = TEXT) {
	const schema = `rb_nested_${randomBytes(6).toString("hex")}`;
	const session = {
		connectionString: url,
		application_name: schema,
		lock_timeout: 20_000,
		statement_timeout: 25_000,
		options: `-c search_path=${schema},pg_catalog`,
	};
	const admin = new Client({ ...session, application_name: `${schema}_admin` });
	await admin.connect();
	const run = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows;
	await run(`CREATE SCHEMA ${schema}`);
	for (const statement of columns.prepare) await run(statement);
	await run(
		"CREATE TABLE document (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	await run(
		"CREATE TABLE org_member (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))",
	);
	await run(`CREATE TABLE team (tenant_id ${columns.type} NOT NULL, id text NOT NULL)`);
	await run(
		`CREATE TABLE team_member (tenant_id ${columns.type} NOT NULL, team_id text NOT NULL, user_id ${columns.type} NOT NULL)`,
	);
	const profile = { schema, prefix: "rolebook_control" } as const;
	const resource = {
		resourceType: "document",
		table: [schema, "document"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		hierarchyControl: profile,
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], {}),
	} as const;
	for (const migration of createResourceSharingMigrations(resource)) await run(migration.sql);
	for (const migration of createHierarchyControlMigrations(profile)) await run(migration.sql);
	await run("INSERT INTO document VALUES ('acme', 'doc1', '1')");
	const pool = new Pool({ ...session, max: 5 });
	const executor = createPgExecutor(pool);
	const tables: SqlTeamTables = {
		team: { table: [schema, "team"], idColumn: "id", tenantColumn: "tenant_id" },
		member: {
			table: [schema, "team_member"],
			teamIdColumn: "team_id",
			subjectIdColumn: "user_id",
			tenantColumn: "tenant_id",
		},
	};
	const flat = createSqlTeamDirectory({ executor, tables });
	const nested = createPostgresTeamLineageDirectory(tables, {
		identityStability: "ids_never_reused",
	});
	const eligibility = createPostgresMembershipEligibilityFence({
		table: [schema, "org_member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const fences = createPostgresTeamFences({ tables, eligibility });
	const base: TenantIdentityAdapter = {
		async resolvePrincipal({ tenantId, subject }) {
			const rows = await run(
				"SELECT 1 FROM org_member WHERE organization_id = $1 AND user_id = $2",
				[tenantId, subject.id],
			);
			return {
				eligible: subject.type === "user" && rows.length === 1,
				subject,
				tenantScope: { type: "workspace", id: tenantId },
				assignments: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const sharingOver = (mode: "flat" | "nested") => {
		const profileId = hierarchyControlTables(profile).profileId;
		const identity =
			mode === "flat"
				? withTeams(base, { teams: flat })
				: withTeamLineage(base, {
						profileId,
						teamType: "team",
						identityStability: "ids_never_reused",
						async teamExists(input) {
							return (
								await nested.readEndpoint({
									executor,
									tenantId: input.tenantId,
									group: input.team,
								})
							).present;
						},
						async readGraphToken() {
							return "absent";
						},
						async resolve({ tenantId, subject }) {
							return resolveTeamLineage({
								profile: {
									tenantId,
									profileId,
									groupType: "team",
									identityStability: "ids_never_reused",
								},
								graph: "absent",
								directGroups: await nested.readDirectTeams({ executor, tenantId, subject }),
								reader: {
									async readNode() {
										return null;
									},
									async readParentEdges() {
										return [];
									},
								},
								registry: {
									readEndpoint: (group) => nested.readEndpoint({ executor, tenantId, group }),
								},
							});
						},
					});
		const lockEligibleSubjects: PostgresEligibilityFence = async (input) => {
			for (const subject of input.subjects)
				if (
					subject.type === "team" &&
					!(
						await nested.readEndpoint({
							executor: input.executor,
							tenantId: input.tenantId,
							group: subject,
							lock: "share",
						})
					).present
				)
					return false;
			const users = input.subjects.filter((subject) => subject.type !== "team");
			return users.length === 0 || eligibility({ ...input, subjects: users });
		};
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			groupSubjectTypes: ["team"],
			...(mode === "flat"
				? fences
				: {
						lockEligibleSubjects,
						groupGraph: {
							teamType: "team",
							identityStability: "ids_never_reused" as const,
							directory: nested,
						},
					}),
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: { manager: "manager", viewer: "viewer", blocked: "blocked" },
						actions: { read: "document:read", manage: "document:manage" },
						management: {
							members: "document:manage",
							invitations: "document:manage",
							ownership: "document:manage",
						},
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		});
		const as = (actor: ResourceRef) => sharing.forTenant({ tenantId: "acme", actor });
		return {
			initialize: () =>
				adapter.initializeResource({
					tenantId: "acme",
					resourceId: "doc1",
					owner,
					actor: owner,
					occurredAt: new Date(),
				}),
			grant: (actor: ResourceRef, subject: ResourceRef, role: "manager" | "viewer" | "blocked") =>
				as(actor).execute({
					kind: "grantRole",
					resource: doc,
					subject,
					role,
					idempotencyKey: crypto.randomUUID(),
				}),
			canManage: async (actor: ResourceRef) =>
				(await as(actor).authorize({ resource: doc, action: "manage" })).allowed,
		};
	};
	return {
		run,
		executor,
		flat,
		nested,
		fences,
		sharingOver,
		/** The statement one of the pool's sessions waits on, once one does. */
		async blockedStatement(): Promise<string> {
			for (let attempt = 0; attempt < 500; attempt += 1) {
				const [row] = await run(
					"SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
					[schema],
				);
				if (row) return String(row.query);
				await Bun.sleep(10);
			}
			throw new Error("no session waited for a lock");
		},
		async storedRole(subject: ResourceRef) {
			const [row] = await run("SELECT role FROM document_rolebook_member WHERE subject_id = $1", [
				subject.id,
			]);
			return row?.role;
		},
		async connect() {
			const client = new Client({ ...session, application_name: `${schema}_other` });
			await client.connect();
			return client;
		},
		async close() {
			await pool.end();
			await run(`DROP SCHEMA ${schema} CASCADE`);
			await admin.end();
		},
	};
}

postgresDescribe("a team change that commits while a nested-team mutation waits for it", () => {
	const race = async (options: {
		/** The access Bob starts with, granted by the owner. */
		readonly before: readonly (readonly [ResourceRef, "manager" | "blocked"])[];
		readonly member: string | undefined;
		readonly change: string;
		readonly code: "NOT_FOUND_OR_DENIED" | "FORBIDDEN";
	}) => {
		const world = await open();
		const other = await world.connect();
		try {
			await world.run(
				"INSERT INTO org_member VALUES ('acme', 'owner'), ('acme', 'bob'), ('acme', 'mallory')",
			);
			await world.run("INSERT INTO team VALUES ('acme', 'eng'), ('acme', 'frozen')");
			if (options.member)
				await world.run("INSERT INTO team_member VALUES ('acme', $1, 'bob')", [options.member]);
			const sharing = world.sharingOver("nested");
			expect(await sharing.initialize()).toBe("applied");
			for (const [subject, role] of options.before)
				expect(await sharing.grant(owner, subject, role)).toMatchObject({ code: "APPLIED" });
			expect(await sharing.canManage(bob)).toBe(true);

			await other.query("BEGIN");
			await other.query(options.change);
			// Preflight still sees the old teams; only the fence in the transaction can refuse.
			const mutation = sharing.grant(bob, mallory, "viewer");
			expect(await world.blockedStatement()).toMatch(/^LOCK TABLE .*"team_member" IN SHARE MODE$/);
			await other.query("COMMIT");
			expect(await mutation).toEqual({ ok: false, code: options.code });
			expect(await world.storedRole(mallory)).toBeUndefined();
			expect(await sharing.canManage(bob)).toBe(false);
		} finally {
			await other.end();
			await world.close();
		}
	};

	test("a removal refuses the grant the team authorized", () =>
		race({
			before: [[team("eng"), "manager"]],
			member: "eng",
			change: "DELETE FROM team_member WHERE user_id = 'bob' AND team_id = 'eng'",
			code: "NOT_FOUND_OR_DENIED",
		}));

	test("joining a team whose role denies management refuses the grant", () =>
		race({
			before: [
				[bob, "manager"],
				[team("frozen"), "blocked"],
			],
			member: undefined,
			change: "INSERT INTO team_member VALUES ('acme', 'frozen', 'bob')",
			code: "FORBIDDEN",
		}));

	test("a change that arrives later waits for the grant to commit", async () => {
		const world = await open();
		const other = await world.connect();
		try {
			await world.run("INSERT INTO team VALUES ('acme', 'eng')");
			await world.run("INSERT INTO team_member VALUES ('acme', 'eng', 'bob')");
			await other.query("SET lock_timeout = '200ms'");
			await world.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				await world.nested.lockMembership({ executor: tx });
				// The lock itself reads nothing, so the transaction has no snapshot yet.
				await tx.query("SET TRANSACTION NOT DEFERRABLE");
				await expect(
					other.query("DELETE FROM team_member WHERE user_id = 'bob'"),
				).rejects.toMatchObject({ code: "55P03" });
			});
			await other.query("DELETE FROM team_member WHERE user_id = 'bob'");
		} finally {
			await other.end();
			await world.close();
		}
	});
});

for (const columns of [
	TEXT,
	{
		name: "text with a case-insensitive ICU collation",
		type: "text COLLATE ci",
		prepare: [
			"CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)",
		],
	},
	{ name: "citext", type: "citext", prepare: ["CREATE EXTENSION citext"] },
] satisfies IdColumns[]) {
	postgresDescribe(`team rows match the exact user and tenant (${columns.name})`, () => {
		let world: Awaited<ReturnType<typeof open>>;
		const inTransaction = <T>(work: (tx: ParameterizedSqlExecutor) => Promise<T>) =>
			world.executor.transaction({ isolationLevel: "serializable" }, work);
		beforeAll(async () => {
			world = await open(columns);
			await world.run(
				"INSERT INTO org_member VALUES ('acme', 'owner'), ('acme', 'bob'), ('acme', 'BOB'), ('acme', 'carol'), ('acme', 'mallory')",
			);
			// Tenant ACME is another tenant, with a team of the same ID and one of its own.
			await world.run(
				"INSERT INTO team VALUES ('acme', 'eng'), ('ACME', 'eng'), ('ACME', 'other')",
			);
			await world.run(
				"INSERT INTO team_member VALUES ('acme', 'eng', 'BOB'), ('ACME', 'eng', 'carol'), ('ACME', 'other', 'carol')",
			);
		});
		afterAll(async () => {
			await world?.close();
		});

		test("the flat and nested directories report only the exact subject's teams", async () => {
			const { flat, nested, executor } = world;
			const teams = async (tenantId: string, id: string) => {
				const input = { tenantId, subject: user(id) };
				const answer = (await flat.teamsOf(input)).map((ref) => ref.id);
				for (const lock of ["none", "share"] as const)
					expect(
						await inTransaction(async (tx) =>
							(await nested.readDirectTeams({ ...input, executor: tx, lock })).map((ref) => ref.id),
						),
					).toEqual(answer);
				return answer;
			};
			expect(await teams("acme", "BOB")).toEqual(["eng"]);
			expect(await teams("acme", "bob")).toEqual([]);
			expect(await teams("acme", "carol")).toEqual([]);
			expect(await teams("ACME", "carol")).toEqual(["eng", "other"]);
			expect(await teams("Acme", "BOB")).toEqual([]);

			for (const [tenantId, id, present] of [
				["acme", "eng", true],
				["ACME", "other", true],
				["acme", "other", false],
				["Acme", "eng", false],
			] as const) {
				expect(await flat.teamExists({ tenantId, team: team(id) })).toBe(present);
				expect((await nested.readEndpoint({ executor, tenantId, group: team(id) })).present).toBe(
					present,
				);
			}
			const members = async (tenantId: string, id: string) =>
				(await flat.membersOf({ tenantId, group: team(id), limit: 10 })).members.map(
					(ref) => ref.id,
				);
			expect(await members("acme", "eng")).toEqual(["BOB"]);
			expect(await members("ACME", "eng")).toEqual(["carol"]);
			expect(await members("acme", "other")).toEqual([]);
		});

		test("the fences refuse another user's membership and another tenant's team", async () => {
			const eligible = (tenantId: string, id: string) =>
				inTransaction((tx) =>
					world.fences.lockEligibleSubjects({
						executor: tx,
						tenantId,
						subjects: [team(id)],
					} as Parameters<PostgresEligibilityFence>[0]),
				);
			expect(await eligible("acme", "eng")).toBe(true);
			expect(await eligible("acme", "other")).toBe(false);
			const holds = (tenantId: string, id: string) =>
				inTransaction((tx) =>
					world.fences.revalidateAuthorizationFacts({
						executor: tx,
						tenantId,
						facts: [
							{
								type: TEAM_MEMBERSHIP_AUTHORIZATION_FACT,
								tenantId,
								subject: user(id),
								group: team("eng"),
								values: { teamType: "team", teamId: "eng" },
							},
							{
								type: TEAM_SET_AUTHORIZATION_FACT,
								tenantId,
								subject: user(id),
								values: { teamType: "team", teamIds: '["eng"]' },
							},
						],
					} as unknown as Parameters<typeof world.fences.revalidateAuthorizationFacts>[0]),
				);
			expect(await holds("acme", "BOB")).toBe(true);
			expect(await holds("acme", "bob")).toBe(false);
			expect(await holds("acme", "carol")).toBe(false);
		});

		for (const mode of ["flat", "nested"] as const)
			test(`${mode} teams give access to the exact member only`, async () => {
				for (const table of ["member", "owner"])
					await world.run(`DELETE FROM document_rolebook_${table}`);
				const sharing = world.sharingOver(mode);
				expect(await sharing.initialize()).toBe("applied");
				expect(await sharing.grant(owner, team("eng"), "manager")).toMatchObject({
					code: "APPLIED",
				});
				for (const stranger of [bob, user("carol")]) {
					expect(await sharing.canManage(stranger)).toBe(false);
					expect(await sharing.grant(stranger, mallory, "viewer")).toEqual({
						ok: false,
						code: "NOT_FOUND_OR_DENIED",
					});
				}
				expect(await sharing.canManage(user("BOB"))).toBe(true);
				expect(await sharing.grant(user("BOB"), mallory, "viewer")).toMatchObject({
					code: "APPLIED",
				});
			});
	});
}
