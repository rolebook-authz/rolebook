import { describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import type { ResourceRef } from "@rolebook/core";
import {
	HierarchyUnavailableError,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import {
	GROUP_LINEAGE_FACT_TYPE,
	MAX_BINDING_ASSIGNMENTS,
} from "@rolebook/sharing/internal/transaction-runtime";
import { TeamDirectoryError, resolveTeamLineage, withTeamLineage } from "../src/index.js";
import { nestedTeamRefsFromIds } from "../src/nested-directory.js";
import { createPostgresTeamLineageDirectory, DEFAULT_SQL_TEAM_TABLES } from "../src/sql.js";
import { createSqliteTeamLineageDirectory } from "../src/sqlite.js";
import { sqlRun } from "./sqlite-statements.js";
import { pgliteExecutor } from "./support.js";

const tenantId = "tenantgraph";
const actor: ResourceRef = { type: "user", id: "ada" };
const child: ResourceRef = { type: "team", id: "child" };
const parent: ResourceRef = { type: "team", id: "parent" };

function identity(): TenantIdentityAdapter {
	return {
		async resolvePrincipal(): Promise<TenantPrincipal> {
			return {
				eligible: true,
				subject: actor,
				tenantScope: { type: "workspace", id: tenantId },
				assignments: [],
				authorizationFacts: [],
				groups: [{ type: "project", id: "brand" }],
			};
		},
		async matchesInvitationRecipient(input) {
			return input.recipient.type === "subject" && input.recipient.subject.id === actor.id;
		},
	};
}

describe("withTeamLineage", () => {
	test("attaches effective groups and refuses a nested invitation without the lineage fact", async () => {
		const source = {
			profileId: "profile_main",
			teamType: "team",
			identityStability: "registry_incarnation" as const,
			workspaceResourceType: "org",
			async teamExists(input: { readonly team: ResourceRef }) {
				return input.team.id === "child";
			},
			async readGraphToken() {
				return "0";
			},
			async resolve() {
				return {
					ok: true as const,
					graph: "active" as const,
					direct: [child],
					groups: [child, parent],
					nodes: [
						{ group: child, witness: "1", direct: true, contributingDirect: [child], longestUp: 1 },
						{
							group: parent,
							witness: "1",
							direct: false,
							contributingDirect: [child],
							longestUp: 0,
						},
					],
					maxDepth: 1,
				};
			},
		};
		const wrapped = withTeamLineage(identity(), source);
		const principal = await wrapped.resolvePrincipal({ tenantId, subject: actor });
		expect(principal.groups?.map((group) => group.id)).toEqual(["brand", "child", "parent"]);
		const lineage = principal.authorizationFacts?.find(
			(fact) => fact.type === GROUP_LINEAGE_FACT_TYPE,
		);
		expect(lineage?.values.direct).toBe('["child"]');
		expect(lineage?.values.graph).toBe("0");
		const team = await wrapped.resolvePrincipal({ tenantId, subject: child });
		expect(team).toMatchObject({
			eligible: true,
			group: true,
			tenantScope: { type: "org", id: tenantId },
		});
		const missing = await wrapped.resolvePrincipal({ tenantId, subject: parent });
		expect(missing).toMatchObject({ eligible: false, group: true });
		await expect(
			wrapped.matchesInvitationRecipient({
				tenantId,
				principal: { ...principal, authorizationFacts: [] },
				recipient: { type: "subject", subject: parent },
			}),
		).rejects.toBeInstanceOf(HierarchyUnavailableError);
		expect(
			await wrapped.matchesInvitationRecipient({
				tenantId,
				principal,
				recipient: { type: "subject", subject: parent },
			}),
		).toBe(true);
		const resolved = await resolveTeamLineage({
			profile: {
				tenantId,
				profileId: "profile_main",
				groupType: "team",
				identityStability: "ids_never_reused",
			},
			graph: "absent",
			directGroups: [],
			reader: {
				async readNode() {
					return null;
				},
				async readParentEdges() {
					return [];
				},
			},
			registry: {
				async readEndpoint() {
					return { present: false as const };
				},
			},
		});
		expect(resolved.ok).toBe(true);
	});

	test("does not hide an unfenced base assignment behind the lineage fact", async () => {
		const base: TenantIdentityAdapter = {
			async resolvePrincipal() {
				return {
					eligible: true,
					subject: actor,
					tenantScope: { type: "workspace", id: tenantId },
					assignments: [
						{
							subject: actor,
							role: "member",
							scope: { resource: actor, appliesTo: "self" },
						},
					],
					authorizationFacts: [],
				};
			},
			async matchesInvitationRecipient() {
				return false;
			},
		};
		const wrapped = withTeamLineage(base, {
			profileId: "profile_main",
			teamType: "team",
			identityStability: "ids_never_reused",
			async teamExists() {
				return false;
			},
			async readGraphToken() {
				return "absent";
			},
			async resolve() {
				throw new Error("resolution must not run");
			},
		});
		const principal = await wrapped.resolvePrincipal({ tenantId, subject: actor });
		expect(principal.eligible).toBe(false);
		expect(principal.authorizationFacts ?? []).toHaveLength(0);
	});

	test("keeps eligibility when the base assignment already has a subject-scoped fact", async () => {
		const base: TenantIdentityAdapter = {
			async resolvePrincipal() {
				return {
					eligible: true,
					subject: actor,
					tenantScope: { type: "workspace", id: tenantId },
					assignments: [
						{
							subject: actor,
							role: "member",
							scope: { resource: actor, appliesTo: "self" },
						},
					],
					authorizationFacts: [
						{ type: "role", tenantId, subject: actor, values: { role: "member" } },
					],
				};
			},
			async matchesInvitationRecipient() {
				return false;
			},
		};
		const wrapped = withTeamLineage(base, {
			profileId: "profile_main",
			teamType: "team",
			identityStability: "ids_never_reused",
			async teamExists() {
				return false;
			},
			async readGraphToken() {
				return "absent";
			},
			async resolve() {
				return {
					ok: true as const,
					graph: "absent" as const,
					direct: [],
					groups: [],
					nodes: [],
					maxDepth: 0,
				};
			},
		});
		const principal = await wrapped.resolvePrincipal({ tenantId, subject: actor });
		expect(principal.eligible).toBe(true);
		expect(
			principal.authorizationFacts?.some((fact) => fact.type === GROUP_LINEAGE_FACT_TYPE),
		).toBe(true);
	});

	test("refuses 65 merged groups as principal_cap and keeps a 64-group budget", async () => {
		const teams = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				type: "team" as const,
				id: `t${index.toString().padStart(2, "0")}`,
			}));
		const source = (count: number, resolved: { current: boolean }) => ({
			profileId: "profile_main",
			teamType: "team",
			identityStability: "ids_never_reused" as const,
			async teamExists() {
				return false;
			},
			async readGraphToken() {
				return "absent";
			},
			async resolve() {
				resolved.current = true;
				const groups = teams(count);
				return {
					ok: true as const,
					graph: "absent" as const,
					direct: groups,
					groups,
					nodes: groups.map((group) => ({
						group,
						witness: null,
						direct: true,
						contributingDirect: [group],
						longestUp: 0,
					})),
					maxDepth: 0,
				};
			},
		});
		const within = { current: false };
		const accepted = await withTeamLineage(identity(), source(63, within)).resolvePrincipal({
			tenantId,
			subject: actor,
		});
		expect(within.current).toBe(true);
		expect(accepted.groups).toHaveLength(64);
		const overflow = { current: false };
		await expect(
			withTeamLineage(identity(), source(64, overflow)).resolvePrincipal({
				tenantId,
				subject: actor,
			}),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "principal_cap" });
		expect(overflow.current).toBe(true);
	});

	test("refuses more than 256 raw assignments before lineage expansion", async () => {
		const assignment = {
			subject: actor,
			role: "member",
			scope: { resource: actor, appliesTo: "self" as const },
		};
		const fact = { type: "role", tenantId, subject: actor, values: { role: "member" } };
		const base = (count: number): TenantIdentityAdapter => ({
			async resolvePrincipal() {
				return {
					eligible: true,
					subject: actor,
					tenantScope: { type: "workspace", id: tenantId },
					assignments: Array.from({ length: count }, () => assignment),
					authorizationFacts: [fact],
				};
			},
			async matchesInvitationRecipient() {
				return false;
			},
		});
		const source = (resolved: { current: boolean }) => ({
			profileId: "profile_main",
			teamType: "team",
			identityStability: "ids_never_reused" as const,
			async teamExists() {
				return false;
			},
			async readGraphToken() {
				return "absent";
			},
			async resolve() {
				resolved.current = true;
				return {
					ok: true as const,
					graph: "absent" as const,
					direct: [],
					groups: [],
					nodes: [],
					maxDepth: 0,
				};
			},
		});
		const within = { current: false };
		const accepted = await withTeamLineage(
			base(MAX_BINDING_ASSIGNMENTS),
			source(within),
		).resolvePrincipal({ tenantId, subject: actor });
		expect(within.current).toBe(true);
		expect(accepted.eligible).toBe(true);
		expect(accepted.assignments).toHaveLength(MAX_BINDING_ASSIGNMENTS);
		const overflow = { current: false };
		await expect(
			withTeamLineage(base(MAX_BINDING_ASSIGNMENTS + 1), source(overflow)).resolvePrincipal({
				tenantId,
				subject: actor,
			}),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "budget_exhausted" });
		expect(overflow.current).toBe(false);
	});
});

describe("team lineage directories", () => {
	test("sqlite and postgres directories read the current row", async () => {
		const sqlite = createBunSqliteExecutor(":memory:");
		await sqlRun(sqlite, "CREATE TABLE team (tenant_id TEXT, id TEXT, incarnation TEXT)");
		await sqlRun(sqlite, "CREATE TABLE team_member (tenant_id TEXT, team_id TEXT, user_id TEXT)");
		await sqlRun(sqlite, "INSERT INTO team VALUES ('tenantgraph', 'child', '7')");
		await sqlRun(sqlite, "INSERT INTO team_member VALUES ('tenantgraph', 'child', 'ada')");
		const sqliteDirectory = createSqliteTeamLineageDirectory({
			teamTable: "team",
			memberTable: "team_member",
			identityStability: "registry_incarnation",
			incarnationColumn: "incarnation",
		});
		const sqliteExecutor = sqlite;
		expect(
			(
				await sqliteDirectory.readDirectTeams({
					executor: sqliteExecutor,
					tenantId,
					subject: actor,
				})
			).map((team) => team.id),
		).toEqual(["child"]);
		await expect(
			sqliteDirectory.readDirectTeams({
				executor: sqliteExecutor,
				tenantId,
				subject: { type: "service", id: actor.id },
			}),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "lineage_invalid" });
		expect(
			await sqliteDirectory.readEndpoint({ executor: sqliteExecutor, tenantId, group: child }),
		).toEqual({
			present: true,
			incarnation: "7",
		});
		const database = new PGlite();
		await database.exec(`
			CREATE TABLE team (tenant_id text, id text, incarnation text);
			CREATE TABLE team_member (tenant_id text, team_id text, user_id text);
			INSERT INTO team VALUES ('tenantgraph', 'child', '7');
			INSERT INTO team_member VALUES ('tenantgraph', 'child', 'ada');
		`);
		const postgresDirectory = createPostgresTeamLineageDirectory(DEFAULT_SQL_TEAM_TABLES, {
			identityStability: "registry_incarnation",
			incarnationColumn: "incarnation",
		});
		const executor = pgliteExecutor(database);
		expect(
			(
				await postgresDirectory.readDirectTeams({
					executor,
					tenantId,
					subject: actor,
					lock: "none",
				})
			).map((team) => team.id),
		).toEqual(["child"]);
		await expect(
			postgresDirectory.readDirectTeams({
				executor,
				tenantId,
				subject: { type: "service", id: actor.id },
				lock: "none",
			}),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "lineage_invalid" });
		expect(
			await postgresDirectory.readEndpoint({ executor, tenantId, group: child, lock: "share" }),
		).toEqual({
			present: true,
			incarnation: "7",
		});
		await database.close();
		await sqlite.close();
		const root = await Bun.file(new URL("../src/index.ts", import.meta.url)).text();
		expect(root.includes("@rolebook/sharing-sqlite")).toBe(false);
	});

	test("classifies 65 direct teams and malformed registry ids, and leaves driver failures unchanged", async () => {
		const malformedId = "x".repeat(129);
		const sqlite = createBunSqliteExecutor(":memory:");
		await sqlRun(sqlite, "CREATE TABLE team (tenant_id TEXT, id TEXT, incarnation TEXT)");
		await sqlRun(sqlite, "CREATE TABLE team_member (tenant_id TEXT, team_id TEXT, user_id TEXT)");
		const insert = (id: string) =>
			sqlRun(sqlite, "INSERT INTO team VALUES ('tenantgraph', ?, '1')", id);
		const member = (id: string) =>
			sqlRun(sqlite, "INSERT INTO team_member VALUES ('tenantgraph', ?, 'ada')", id);
		for (let index = 0; index < 64; index += 1) {
			const id = `t${index.toString().padStart(2, "0")}`;
			await insert(id);
			await member(id);
		}
		const sqliteDirectory = createSqliteTeamLineageDirectory({
			teamTable: "team",
			memberTable: "team_member",
			identityStability: "registry_incarnation",
			incarnationColumn: "incarnation",
		});
		const sqliteExecutor = sqlite;
		expect(
			await sqliteDirectory.readDirectTeams({ executor: sqliteExecutor, tenantId, subject: actor }),
		).toHaveLength(64);
		await insert("t64");
		await member("t64");
		await expect(
			sqliteDirectory.readDirectTeams({ executor: sqliteExecutor, tenantId, subject: actor }),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "principal_cap" });
		await sqlRun(sqlite, "DELETE FROM team_member");
		await sqlRun(sqlite, "DELETE FROM team");
		await insert(malformedId);
		await member(malformedId);
		await expect(
			sqliteDirectory.readDirectTeams({ executor: sqliteExecutor, tenantId, subject: actor }),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "registry_unavailable" });
		const driver = new Error("driver down");
		await expect(
			sqliteDirectory.readDirectTeams({
				executor: {
					async query() {
						throw driver;
					},
					async transaction() {
						throw driver;
					},
				},
				tenantId,
				subject: actor,
			}),
		).rejects.toBe(driver);

		const database = new PGlite();
		await database.exec(`
			CREATE TABLE team (tenant_id text, id text, incarnation text);
			CREATE TABLE team_member (tenant_id text, team_id text, user_id text);
		`);
		for (let index = 0; index < 64; index += 1) {
			const id = `t${index.toString().padStart(2, "0")}`;
			await database.exec(
				`INSERT INTO team VALUES ('tenantgraph', '${id}', '1'); INSERT INTO team_member VALUES ('tenantgraph', '${id}', 'ada');`,
			);
		}
		const postgresDirectory = createPostgresTeamLineageDirectory(DEFAULT_SQL_TEAM_TABLES, {
			identityStability: "registry_incarnation",
			incarnationColumn: "incarnation",
		});
		const executor = pgliteExecutor(database);
		expect(
			await postgresDirectory.readDirectTeams({ executor, tenantId, subject: actor, lock: "none" }),
		).toHaveLength(64);
		await database.exec(
			"INSERT INTO team VALUES ('tenantgraph', 't64', '1'); INSERT INTO team_member VALUES ('tenantgraph', 't64', 'ada');",
		);
		await expect(
			postgresDirectory.readDirectTeams({ executor, tenantId, subject: actor, lock: "none" }),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "principal_cap" });
		await database.exec("DELETE FROM team_member; DELETE FROM team");
		await database.exec(
			`INSERT INTO team VALUES ('tenantgraph', '${malformedId}', '1'); INSERT INTO team_member VALUES ('tenantgraph', '${malformedId}', 'ada');`,
		);
		await expect(
			postgresDirectory.readDirectTeams({ executor, tenantId, subject: actor, lock: "none" }),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "registry_unavailable" });
		const postgresDriver = new Error("driver down");
		await expect(
			postgresDirectory.readDirectTeams({
				executor: {
					async query() {
						throw postgresDriver;
					},
					async transaction() {
						throw postgresDriver;
					},
				},
				tenantId,
				subject: actor,
				lock: "none",
			}),
		).rejects.toBe(postgresDriver);
		await database.close();
		await sqlite.close();
	});

	test("passes an unrelated team-directory error through without relabeling it", () => {
		const error = new TeamDirectoryError("INVALID_LIMIT", "synthetic directory classification");
		const ids: unknown[] = [];
		Object.defineProperty(ids, Symbol.iterator, {
			value: () => ({
				next() {
					throw error;
				},
			}),
		});
		let caught: unknown;
		try {
			nestedTeamRefsFromIds(ids);
		} catch (thrown) {
			caught = thrown;
		}
		expect(caught).toBe(error);
		expect(caught).not.toBeInstanceOf(HierarchyUnavailableError);
	});
});
