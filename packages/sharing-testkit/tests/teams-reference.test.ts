import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	type SharingTeamsContractFactory,
	sharingTeamsContract,
	sharingTeamsContractRoles,
	sharingTeamsContractSubjects,
	sharingTeamsContractTeams,
	sharingTeamsContractTenants,
} from "../src/index.js";

/**
 * Runs the teams contract against the built memory adapter with a minimal team-aware identity
 * written here, so the testkit does not depend on @rolebook/teams. That package runs the same
 * contract against its real `withTeams()` identity and the PostgreSQL adapter.
 */

const { primary: tenantA, secondary: tenantB } = sharingTeamsContractTenants;
const individuals: readonly ResourceRef[] = Object.values(sharingTeamsContractSubjects);
const teamFact = "testkit.team-member";

const policy = definePolicy({
	resources: {
		project: {
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
			],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:update" }],
		},
	},
});

function referenceFactory(): SharingTeamsContractFactory {
	return {
		create() {
			const teams = new Map<string, Map<string, Set<string>>>([
				[
					tenantA,
					new Map([
						["design", new Set()],
						["marketing", new Set()],
					]),
				],
				[tenantB, new Map([["research", new Set()]])],
			]);
			const teamsOf = (tenantId: string, userId: string) =>
				[...(teams.get(tenantId) ?? new Map<string, Set<string>>()).entries()]
					.filter(([, members]) => members.has(userId))
					.map(([id]) => Object.freeze({ type: "team", id }));
			const individual = (tenantId: string, subject: ResourceRef) =>
				tenantId === tenantA &&
				individuals.some((known) => known.type === subject.type && known.id === subject.id);
			const principalOf = ({
				tenantId,
				subject,
			}: {
				readonly tenantId: string;
				readonly subject: ResourceRef;
			}): TenantPrincipal => {
				const tenantScope = { type: "workspace", id: tenantId };
				if (subject.type === "team")
					return {
						eligible: teams.get(tenantId)?.has(subject.id) === true,
						subject,
						tenantScope,
						assignments: [],
						group: true,
					};
				const groups = individual(tenantId, subject) ? teamsOf(tenantId, subject.id) : [];
				return {
					eligible: individual(tenantId, subject),
					subject,
					tenantScope,
					assignments: [],
					groups,
					authorizationFacts: groups.map((group) => ({
						type: teamFact,
						tenantId,
						subject,
						values: { teamId: group.id },
						// Tagged with its team, as withTeams() does: an untagged fact cannot fence the
						// team's membership, so the sharing module refuses a mutation without it.
						group,
					})),
				};
			};
			const identity: TenantIdentityAdapter = {
				async resolvePrincipal(input): Promise<TenantPrincipal> {
					return principalOf(input);
				},
				// Strict listing pages capture the actor in the memory snapshot's opening turn.
				capturePagePrincipal(input) {
					return { principal: principalOf(input), expiryDependencies: [] };
				},
				async matchesInvitationRecipient({ tenantId, principal, recipient }) {
					if (recipient.type !== "subject" || !individual(tenantId, principal.subject))
						return false;
					return recipient.subject.type === "team"
						? teamsOf(tenantId, principal.subject.id).some(
								(group) => group.id === recipient.subject.id,
							)
						: recipient.subject.id === principal.subject.id;
				},
			};
			const adapter = createMemorySharingAdapter({
				fenceEligibleSubjects: ({ tenantId, subjects }) =>
					subjects.every((subject) =>
						subject.type === "team"
							? teams.get(tenantId)?.has(subject.id) === true
							: individual(tenantId, subject),
					),
				// Strict pages read the same time-free rule as evidence.
				readEligibleSubjects: ({ tenantId, subjects }) => ({
					eligible: subjects.every((subject) =>
						subject.type === "team"
							? teams.get(tenantId)?.has(subject.id) === true
							: individual(tenantId, subject),
					),
					expiryDependencies: [],
				}),
				revalidateAuthorizationFacts: ({ tenantId, facts }) =>
					facts.every(
						(fact) =>
							fact.type === teamFact &&
							teams
								.get(tenantId)
								?.get(fact.values.teamId ?? "")
								?.has(fact.subject.id) === true,
					),
			});
			const roles = Object.fromEntries(
				sharingTeamsContractRoles.map((role) => [role, `project_${role}` as const]),
			) as Record<(typeof sharingTeamsContractRoles)[number], "project_viewer">;
			const definition = defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: roles,
						ownershipRole: "project_owner",
						actions: {
							read: "project:read",
							update: "project:update",
							manage_members: "project:manage_members",
							manage_invitations: "project:manage_invitations",
							transfer_ownership: "project:transfer_ownership",
						},
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter,
					},
				},
			});
			return {
				adapter,
				sharing: createSharing<SharingResourceConfigurations>({
					definition,
					identity,
					invitationTokens: createHmacInvitationTokens(
						"rbk1_DdINDI-O_OBkbOs1AaMb3VaAb5FHgPIgIkngnMGV7uomVQlV5",
					),
				}),
				seed(id, memberships = []) {
					adapter.seed({
						tenantId: tenantA,
						resourceId: id,
						resource: trustedResource({ type: "project", id }, [], {}),
						owner: sharingTeamsContractSubjects.owner,
						memberships,
					});
				},
				addTeamMember(team, user, tenantId = tenantA) {
					teams.get(tenantId)?.get(team.id)?.add(user.id);
				},
				removeTeamMember(team, user) {
					for (const tenant of teams.values()) tenant.get(team.id)?.delete(user.id);
				},
				deleteTeam(team) {
					for (const tenant of teams.values()) tenant.delete(team.id);
				},
			};
		},
	};
}

describe("reference memory adapter satisfies the teams contract", () => {
	for (const contract of sharingTeamsContract(referenceFactory())) {
		test(contract.name, contract.run);
	}
});

test("exports an immutable teams contract surface", () => {
	const contracts = sharingTeamsContract(referenceFactory());
	expect(Object.isFrozen(contracts)).toBe(true);
	expect(contracts.length).toBe(13);
	expect(sharingTeamsContractTeams.research.type).toBe("team");
});

test("a fixture that ignores teams fails the contract", async () => {
	const broken: SharingTeamsContractFactory = {
		async create() {
			const fixture = await referenceFactory().create();
			return { ...fixture, addTeamMember() {} };
		},
	};
	const [inherits] = sharingTeamsContract(broken);
	await expect(inherits?.run()).rejects.toThrow("inherits the team's editor role");
});
