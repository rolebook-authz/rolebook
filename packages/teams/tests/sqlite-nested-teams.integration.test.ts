/**
 * Nested teams over SQLite tables whose ID columns ignore case: `bob` and `BOB`, and tenants
 * `acme` and `ACME`, stay different, from the directory up to `authorize` and `execute`.
 */
import { expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type SqliteEligibilityFence,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import { resolveTeamLineage, withTeamLineage } from "../src/index.js";
import { createSqliteTeamLineageDirectory } from "../src/sqlite.js";
import {
	documentedGlobalMismatchQuery,
	documentedMismatchQuery,
} from "./documented-mismatch-query.js";

const user = (id: string): ResourceRef => ({ type: "user", id });
const team = (id: string): ResourceRef => ({ type: "team", id });
const allow = <T extends string>(permission: T) => ({ effect: "allow" as const, permission });
const policy = definePolicy({
	resources: { document: { actions: ["read", "manage"] } },
	roles: {
		owner: { scope: "document", rules: [allow("document:read"), allow("document:manage")] },
		manager: { scope: "document", rules: [allow("document:read"), allow("document:manage")] },
		viewer: { scope: "document", rules: [allow("document:read")] },
	},
});

for (const collation of ["BINARY", "NOCASE"])
	test(`nested team rows match the exact user, team and tenant (COLLATE ${collation})`, async () => {
		const executor = createBunSqliteExecutor(":memory:");
		try {
			const id = `TEXT COLLATE ${collation} NOT NULL`;
			for (const statement of [
				"CREATE TABLE document (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
				"CREATE TABLE org_member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
				`CREATE TABLE team (tenant_id ${id}, id ${id}, incarnation TEXT NOT NULL)`,
				`CREATE TABLE team_member (tenant_id ${id}, team_id ${id}, user_id ${id})`,
				"INSERT INTO document (workspace_id, id, version) VALUES ('acme', 'doc1', '1')",
				"INSERT INTO org_member VALUES ('acme', 'owner'), ('acme', 'bob'), ('acme', 'BOB'), ('acme', 'carol'), ('acme', 'mallory')",
				// Tenant ACME is another tenant, with a team of the same ID and one of its own.
				"INSERT INTO team VALUES ('acme', 'eng', '1'), ('ACME', 'eng', '2'), ('ACME', 'other', '3')",
				"INSERT INTO team_member VALUES ('acme', 'eng', 'BOB'), ('ACME', 'eng', 'carol'), ('ACME', 'other', 'carol')",
			])
				await executor.query(statement);
			const directory = createSqliteTeamLineageDirectory({
				teamTable: "team",
				memberTable: "team_member",
				identityStability: "registry_incarnation",
				incarnationColumn: "incarnation",
			});

			const teams = async (tenantId: string, subject: string) =>
				(await directory.readDirectTeams({ executor, tenantId, subject: user(subject) })).map(
					(ref) => ref.id,
				);
			expect(await teams("acme", "BOB")).toEqual(["eng"]);
			expect(await teams("acme", "bob")).toEqual([]);
			expect(await teams("acme", "carol")).toEqual([]);
			expect(await teams("ACME", "carol")).toEqual(["eng", "other"]);
			expect(await teams("Acme", "BOB")).toEqual([]);
			const endpoint = (tenantId: string, group: string) =>
				directory.readEndpoint({ executor, tenantId, group: team(group) });
			expect(await endpoint("acme", "eng")).toEqual({ present: true, incarnation: "1" });
			expect(await endpoint("ACME", "eng")).toEqual({ present: true, incarnation: "2" });
			expect(await endpoint("acme", "ENG")).toEqual({ present: false });
			expect(await endpoint("acme", "other")).toEqual({ present: false });

			const hierarchyControl = { prefix: "rolebook_control" };
			const resource = {
				resourceType: "document",
				table: "document",
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "document",
				hierarchyControl,
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "document", id: String(row.id) }, [], {}),
			} as const;
			await applyResourceSharingMigrations(executor, resource);
			const base: TenantIdentityAdapter = {
				async resolvePrincipal({ tenantId, subject }) {
					const { rows } = await executor.query(
						"SELECT 1 FROM org_member WHERE organization_id = ? AND user_id = ?",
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
			const identity = withTeamLineage(base, {
				profileId: "nested",
				teamType: "team",
				identityStability: "registry_incarnation",
				teamExists: async ({ tenantId, team: { id: group } }) =>
					(await endpoint(tenantId, group)).present,
				readGraphToken: async () => "absent",
				resolve: async ({ tenantId, subject }) =>
					resolveTeamLineage({
						profile: {
							tenantId,
							profileId: "nested",
							groupType: "team",
							identityStability: "registry_incarnation",
						},
						graph: "absent",
						directGroups: await directory.readDirectTeams({ executor, tenantId, subject }),
						reader: { readNode: async () => null, readParentEdges: async () => [] },
						registry: {
							readEndpoint: (group) => directory.readEndpoint({ executor, tenantId, group }),
						},
					}),
			});
			const eligibility = createSqliteMembershipEligibilityFence({
				table: "org_member",
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
			const lockEligibleSubjects: SqliteEligibilityFence = async (input) => {
				for (const group of input.subjects.filter((subject) => subject.type === "team"))
					if (
						!(
							await directory.readEndpoint({
								executor: input.executor,
								tenantId: input.tenantId,
								group,
							})
						).present
					)
						return false;
				const users = input.subjects.filter((subject) => subject.type !== "team");
				return users.length === 0 || eligibility({ ...input, subjects: users });
			};
			const adapter = createSqliteSharingAdapter({
				executor,
				resource,
				groupSubjectTypes: ["team"],
				lockEligibleSubjects,
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation",
					directory,
				},
			});
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						document: {
							adapter,
							ownershipRole: "owner",
							memberRoles: { manager: "manager", viewer: "viewer" },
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
			const doc = { type: "document", id: "doc1" } as const;
			const as = (actor: string) => sharing.forTenant({ tenantId: "acme", actor: user(actor) });
			const grant = (actor: string, subject: ResourceRef, role: "manager" | "viewer") =>
				as(actor).execute({
					kind: "grantRole",
					resource: doc,
					subject,
					role,
					idempotencyKey: crypto.randomUUID(),
				});
			expect(
				await adapter.initializeResource({
					tenantId: "acme",
					resourceId: "doc1",
					owner: user("owner"),
					actor: user("owner"),
					occurredAt: new Date(),
				}),
			).toBe("applied");
			expect(await grant("owner", team("eng"), "manager")).toMatchObject({ code: "APPLIED" });
			for (const stranger of ["bob", "carol"]) {
				expect(await as(stranger).authorize({ resource: doc, action: "manage" })).toMatchObject({
					allowed: false,
				});
				expect(await grant(stranger, user("mallory"), "viewer")).toEqual({
					ok: false,
					code: "NOT_FOUND_OR_DENIED",
				});
			}
			expect(await grant("BOB", user("mallory"), "viewer")).toMatchObject({ code: "APPLIED" });
		} finally {
			await executor.close();
		}
	});

for (const global of [false, true])
	test(`the documented check lists exactly the rows stored in another case (COLLATE NOCASE${global ? ", team IDs unique across tenants" : ""})`, async () => {
		const executor = createBunSqliteExecutor(":memory:");
		try {
			const id = "TEXT COLLATE NOCASE NOT NULL";
			for (const statement of [
				`CREATE TABLE org_member (organization_id ${id}, user_id ${id})`,
				`CREATE TABLE team (tenant_id ${id}, id ${id})`,
				`CREATE TABLE team_member (${global ? "" : `tenant_id ${id}, `}team_id ${id}, user_id ${id})`,
				"INSERT INTO org_member VALUES ('acme', 'ada'), ('acme', 'bob'), ('acme', 'carol'), ('globex', 'dave'), ('globex', 'DAVE'), ('globex', 'erin'), ('GLOBEX', 'ERIN')",
				"INSERT INTO team VALUES ('acme', 'eng'), ('acme', 'ops'), ('globex', 'web'), ('globex', 'WEB')",
				global
					? "INSERT INTO team_member VALUES ('eng', 'ada'), ('ops', 'carol'), ('web', 'dave'), ('ops', 'guest'), ('ghost', 'ADA'), ('ops', 'dave'), ('WEB', 'DAVE'), ('web', 'DAVE'), ('WEB', 'dave'), ('web', 'erin'), ('ENG', 'bob'), ('ops', 'ADA'), ('web', 'ERIN')"
					: "INSERT INTO team_member VALUES ('acme', 'eng', 'ada'), ('acme', 'ops', 'carol'), ('globex', 'web', 'dave'), ('acme', 'ops', 'guest'), ('acme', 'ghost', 'ADA'), ('globex', 'eng', 'dave'), ('acme', 'ops', 'dave'), ('globex', 'WEB', 'DAVE'), ('globex', 'web', 'DAVE'), ('globex', 'WEB', 'dave'), ('globex', 'web', 'erin'), ('acme', 'ENG', 'bob'), ('ACME', 'eng', 'carol'), ('acme', 'ops', 'ADA'), ('ACME', 'ops', 'guest'), ('globex', 'web', 'ERIN')",
			])
				await executor.query(statement);
			const { rows } = await executor.query(
				global ? documentedGlobalMismatchQuery("sqlite") : documentedMismatchQuery("sqlite"),
			);
			expect(rows.map((row) => Object.values(row)).sort()).toEqual(
				global
					? [
							["ENG", "bob"],
							["ops", "ADA"],
							["web", "ERIN"],
						]
					: [
							["ACME", "eng", "carol"],
							["ACME", "ops", "guest"],
							["acme", "ENG", "bob"],
							["acme", "ops", "ADA"],
							["globex", "web", "ERIN"],
						],
			);
		} finally {
			await executor.close();
		}
	});
