/**
 * A stored custom role the tenant removed, or that no longer compiles, has no policy role. A command
 * that takes it away can be filed, and only the owner's authority completes it; nothing that hands it
 * out, or that would lose sight of a deny it may carry, does.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	evaluateGovernancePartyGuards,
	governanceSealEvidence,
	type GovernanceSealFacts,
} from "../src/governance-evidence.js";
import {
	createGovernanceFoundationRequest,
	evaluateGovernanceFoundationSeal,
	readGovernanceFoundationClock,
	recordGovernanceFoundationDecision,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationPayload,
	type GovernanceFoundationRef,
	type GovernanceFoundationRequest,
} from "../src/governance-foundation-types.js";
import {
	GOVERNANCE_UNRESOLVED_POLICY_ROLE,
	governanceAdmitInheritance,
	governanceRecordInheritanceProof,
	type GovernanceProjection,
} from "../src/governance-inheritance-proof.js";
import { governanceMembershipWitnessId } from "../src/governance-rehydrate.js";
import {
	createGovernanceFactAuthority,
	governanceOperationTuples,
} from "../src/governance-session-facts.js";
import { governanceBoundPolicyRoles } from "../src/governance-sql-attachment.js";

const RETIRED = "custom:retired";
const MEMBERS = "project:manage_members";
const NOW = 1_700_000_000_000;
const OWEN: GovernanceFoundationRef = { type: "user", id: "owen" };
const BOB: GovernanceFoundationRef = { type: "user", id: "bob" };
const CAROL: GovernanceFoundationRef = { type: "user", id: "carol" };
const PROJECT = { type: "project", id: "p1" };
const memberRoles = { viewer: "project_viewer" };

const policy = definePolicy({
	resources: {
		folder: { actions: ["read"] },
		project: { parent: "folder", actions: ["read", "manage_members", "transfer_ownership"] },
	},
	roles: {
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "project:read" }] },
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

describe("the roles a command binds", () => {
	const tuples = (boundRoles: readonly string[] | "unavailable") => {
		if (boundRoles === "unavailable") throw new Error("the roles were unavailable");
		return governanceOperationTuples({ policy, managementPermissions: [MEMBERS], boundRoles });
	};
	const management = { type: "project", action: "manage_members" };

	test("revokeMember omits the retired role and checks the management permission alone", () => {
		const bound = governanceBoundPolicyRoles(memberRoles, "project_owner", {
			command: "revokeMember",
			sharingRoles: [RETIRED],
			fieldSharingRoles: [],
		});
		expect(bound).toEqual([]);
		expect(tuples(bound)).toEqual([management]);
		// Only that list is marked: any other empty list is still a missing role.
		expect(tuples([])).toBe("unavailable");
	});

	test("changeRole omits the retired role and keeps the role it hands out", () => {
		const bound = governanceBoundPolicyRoles(memberRoles, "project_owner", {
			command: "changeRole",
			sharingRoles: ["viewer", RETIRED],
			fieldSharingRoles: ["viewer"],
		});
		expect(bound).toEqual(["project_viewer"]);
		expect(tuples(bound)).toEqual([management, { type: "project", action: "read" }]);
	});

	test("a retired role is never handed out, and only a retired custom role is omitted", () => {
		for (const query of [
			{ command: "grantRole", sharingRoles: [RETIRED], fieldSharingRoles: [RETIRED] },
			{ command: "grantRole", sharingRoles: [RETIRED], fieldSharingRoles: [] },
			{ command: "changeRole", sharingRoles: [RETIRED], fieldSharingRoles: [RETIRED] },
			// The caller did not say which roles are handed out.
			{ command: "revokeMember", sharingRoles: [RETIRED] },
			// An unmapped built-in label is a configuration fault.
			{ command: "revokeMember", sharingRoles: ["auditor"], fieldSharingRoles: [] },
		] as const)
			expect(governanceBoundPolicyRoles(memberRoles, "project_owner", query)).toBe("unavailable");
	});
});

/** `subject` holds `policyRole` on `scope`; Owen owns the project. */
function projection(
	subject: GovernanceFoundationRef,
	policyRole: string,
	scope: { readonly type: string; readonly id: string } = PROJECT,
): GovernanceProjection {
	return {
		memberships: [{ scope, subject, policyRole, expiresAt: null }],
		identityAssignments: [],
		owners: [{ scope: PROJECT, subject: OWEN, ownershipRole: "project_owner" }],
		resourceType: "project",
	};
}

describe("an ownership transfer", () => {
	const record = (
		holder: GovernanceFoundationRef,
		policyRole: string,
		formerOwner: { readonly mode: "none" } | { readonly mode: "role"; readonly role: string },
	) =>
		governanceRecordInheritanceProof(
			{
				requester: CAROL,
				decisions: [],
				payload: {
					command: "transferOwnership",
					resource: PROJECT,
					target: BOB,
					formerOwner,
					prior: { kind: "ownership", owner: OWEN, ownershipRevision: "or-1" },
				},
			} as unknown as GovernanceFoundationRequest,
			{
				policy,
				inheritingTypes: new Set<string>(),
				chain: [PROJECT],
				projection: projection(holder, policyRole),
				memberRoles,
				ownershipRole: "project_owner",
				owner: OWEN,
				targetKind: "user",
				closures: new Map([["user\u0000owen", [OWEN]]]),
			},
		);

	test("is unavailable when it would replace a role that no longer resolves", () => {
		// The new owner's own membership is removed; the former owner's is replaced.
		const replaced = { mode: "role", role: "viewer" } as const;
		for (const [holder, formerOwner] of [
			[BOB, { mode: "none" }],
			[OWEN, replaced],
		] as const) {
			expect(record(holder, GOVERNANCE_UNRESOLVED_POLICY_ROLE, formerOwner)).toBe("unavailable");
			expect(record(holder, "project_viewer", formerOwner)).toBe("ok");
		}
	});

	test("ignores an unresolved role it does not touch", () => {
		expect(record(CAROL, GOVERNANCE_UNRESOLVED_POLICY_ROLE, { mode: "none" })).toBe("ok");
	});
});

test("a revoke of a role that no longer resolves waits for the owner", () => {
	const admitted = (requester: GovernanceFoundationRef) => {
		const request = {
			requester,
			decisions: [{ approver: CAROL }],
			payload: {
				command: "revokeMember",
				resource: PROJECT,
				target: BOB,
				prior: { kind: "membership", membershipId: "m1", role: RETIRED, expiresAt: null },
			},
		} as unknown as GovernanceFoundationRequest;
		expect(
			governanceRecordInheritanceProof(request, {
				policy,
				inheritingTypes: new Set<string>(),
				chain: [PROJECT],
				projection: projection(BOB, GOVERNANCE_UNRESOLVED_POLICY_ROLE),
				memberRoles,
				ownershipRole: "project_owner",
				owner: OWEN,
				targetKind: "user",
				closures: new Map([
					["user\u0000carol", [CAROL]],
					["user\u0000owen", [OWEN]],
				]),
				recoveryStanding: () => "ok",
			}),
		).toBe("ok");
		return governanceAdmitInheritance(request, {
			kind: "seal",
			threshold: 1,
			required: 1,
			counted: 1,
			countedApprovers: [CAROL],
		});
	};
	expect(admitted(CAROL)).toBe("pending");
	expect(admitted(OWEN)).toBe("ok");
});

describe("a party that holds a role that no longer resolves", () => {
	const authority = createGovernanceFactAuthority({
		identity: "complete",
		resource: "complete",
		durableContext: ["tenant", "sharing"],
		resourceAttributes: {},
		tenantId: "t1",
		sharingRevision: "9",
	});
	if (authority === "unavailable") throw new Error("fact authority was unavailable");
	const folder = { type: "folder", id: "f1" };
	const command = (kind: "grantRole" | "revokeMember") =>
		({
			command: kind,
			tenantId: "t1",
			target: BOB,
			...(kind === "grantRole"
				? { role: "viewer", expiresAt: null, prior: { kind: "absent" } }
				: { prior: { kind: "membership", membershipId: "m1", role: "viewer", expiresAt: null } }),
		}) as unknown as GovernanceFoundationPayload;
	const guards = (
		party: GovernanceFoundationRef,
		kind: "grantRole" | "revokeMember",
		scope: { readonly type: string; readonly id: string } = PROJECT,
		resolved = false,
	) =>
		evaluateGovernancePartyGuards({
			facts: {
				now: NOW,
				memberships:
					scope === PROJECT
						? [{ subject: party, role: resolved ? "viewer" : RETIRED, expiresAt: null }]
						: [],
				owner: OWEN,
				sharingRevision: "9",
				inheritingTypes: new Set(["folder", "project"]),
				projection: projection(
					party,
					resolved ? `${scope.type}_viewer` : GOVERNANCE_UNRESOLVED_POLICY_ROLE,
					scope,
				),
				policyDocument: policy,
				memberRoles,
				ownershipRole: "project_owner",
				management: { members: MEMBERS, ownership: "project:transfer_ownership" },
				resource: PROJECT,
				factAuthority: authority,
				lockedResource: { hierarchyRevision: "rev-9", parents: [folder], attributes: {} },
			} as unknown as GovernanceSealFacts,
			party,
			partyRole: "approver",
			command: command(kind),
			trusted: trustedResource(PROJECT, [folder], {}),
			principals: [party],
		});

	test("has no readable authority, on the resource or inherited", () => {
		for (const [party, kind, scope] of [
			[CAROL, "revokeMember", PROJECT],
			[CAROL, "revokeMember", folder],
			[OWEN, "grantRole", PROJECT],
			[OWEN, "revokeMember", folder],
		] as const) {
			expect(guards(party, kind, scope)).toBe("unavailable");
			// The same evidence with a role that resolves is readable.
			expect(guards(party, kind, scope, true)).toMatchObject({
				"management.members": party === OWEN ? "ALLOWED" : "NOT_GRANTED",
			});
		}
	});

	test("does not stop the owner from removing a member", () => {
		expect(guards(OWEN, "revokeMember")).toEqual({
			"management.members": "ALLOWED",
			"ceiling.current_role": "ALLOWED",
		});
	});
});

test("a member of the team that holds the role cannot approve taking it away", async () => {
	const crew: GovernanceFoundationRef = { type: "team", id: "crew" };
	const nina: GovernanceFoundationRef = { type: "user", id: "nina" };
	const folder = { type: "folder", id: "f1" };
	const pair = {
		policyRevision: "1",
		tenantRoleRevision: "1",
		governanceRuleId: "rule",
		governanceRuleRevision: "1",
	};
	const seal = async (approver: GovernanceFoundationRef) => {
		const created = createGovernanceFoundationRequest({
			tenantId: "t1",
			requestId: "request-1",
			executionKey: "execution-1",
			requester: OWEN,
			payload: {
				version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
				command: "revokeMember",
				tenantId: "t1",
				resource: { ...PROJECT, incarnation: "inc-1" },
				target: crew,
				prior: {
					kind: "membership",
					membershipId: governanceMembershipWitnessId(crew),
					role: RETIRED,
					expiresAt: null,
				},
			},
			policyRolePair: pair,
			threshold: 1,
			deadline: NOW + 1_000,
			restoreEpoch: "epoch-1",
		});
		if (!created.ok) throw new Error(created.disposition);
		const closure = approver === CAROL ? [CAROL, crew] : [approver];
		const decided = recordGovernanceFoundationDecision(created.request, {
			expectedRevision: created.request.revision,
			approver,
			decision: "approve",
			payloadDigest: created.request.payloadDigest,
			policyRolePair: pair,
			principalClosure: closure,
			now: readGovernanceFoundationClock(() => NOW),
		});
		if (!decided.ok) throw new Error(decided.reason);
		const managers = [CAROL, nina];
		const evidence = await governanceSealEvidence(decided.request, {
			now: NOW,
			policy: { pair, threshold: 1 },
			incarnation: "inc-1",
			memberships: [
				{ subject: crew, role: RETIRED, expiresAt: null },
				...managers.map((subject) => ({ subject, role: "manager", expiresAt: null })),
			],
			owner: OWEN,
			sharingRevision: "9",
			targetEligibility: "eligible",
			targetKind: "group",
			partyEligibility: async () => "eligible",
			groupGraphBound: true,
			inheritingTypes: new Set(),
			projection: {
				memberships: [
					{
						scope: PROJECT,
						subject: crew,
						policyRole: GOVERNANCE_UNRESOLVED_POLICY_ROLE,
						expiresAt: null,
					},
					...managers.map((subject) => ({
						scope: PROJECT,
						subject,
						policyRole: "project_owner",
						expiresAt: null,
					})),
				],
				identityAssignments: [],
				owners: [{ scope: PROJECT, subject: OWEN, ownershipRole: "project_owner" }],
				resourceType: "project",
			},
			principalClosure: async (subject) => (subject.id === CAROL.id ? [CAROL, crew] : [subject]),
			policyDocument: policy,
			memberRoles: { ...memberRoles, manager: "project_owner" },
			ownershipRole: "project_owner",
			management: { members: MEMBERS, ownership: "project:transfer_ownership" },
			resource: PROJECT,
			parents: [folder],
			attributes: {},
		});
		if (evidence === "unavailable") throw new Error("the evidence was unavailable");
		return evaluateGovernanceFoundationSeal(decided.request, evidence);
	};
	expect(await seal(CAROL)).toMatchObject({ kind: "pending", counted: 0 });
	expect(await seal(nina)).toMatchObject({ kind: "seal", counted: 1, countedApprovers: [nina] });
});
