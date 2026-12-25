import { expect, test } from "bun:test";
import { definePolicy, type RoleAssignment } from "@rolebook/core";
import type {
	GovernanceFoundationRequest,
	GovernanceFoundationSealDecision,
} from "../src/governance-foundation-state.js";
import {
	governanceAdmitInheritance,
	governanceClosurePostBound,
	governanceDsActorResult,
	governanceProjectionFromRows,
	governanceRecordInheritanceProof,
	type GovernanceProjectionMembership,
	type GovernanceProjectionOwner,
} from "../src/governance-inheritance-proof.js";

const user = { type: "user", id: "cap" };
const other = { type: "user", id: "fill" };
const owner = { type: "user", id: "owner" };

function hold(
	subject: { type: string; id: string },
	scope: { type: string; id: string } = { type: "project", id: "p1" },
	ownershipRole = "project_owner",
): GovernanceProjectionOwner {
	return { scope, subject, ownershipRole };
}

function rows(
	count: number,
	subject: { type: string; id: string },
): GovernanceProjectionMembership[] {
	return Array.from({ length: count }, (_, index) => ({
		scope: { type: "project", id: `r-${subject.id}-${index}` },
		subject,
		policyRole: "project_viewer",
		expiresAt: null,
	}));
}

function identity(subject: { type: string; id: string }): RoleAssignment {
	return {
		subject,
		role: "project_viewer",
		scope: { resource: { type: "project", id: "p9" }, appliesTo: "self" },
	} as RoleAssignment;
}

const exceeded = { kind: "noncompliance", code: "NOT_GRANTED" } as const;

test("255 membership rows fit, 256 do not, and one owner uses the 256th slot", () => {
	expect(
		governanceClosurePostBound({
			closure: [user],
			memberships: rows(255, user),
			identityAssignments: [],
			owners: [],
		}),
	).toBe("ok");
	expect(
		governanceClosurePostBound({
			closure: [user],
			memberships: rows(256, user),
			identityAssignments: [],
			owners: [],
		}),
	).toEqual(exceeded);
	expect(
		governanceClosurePostBound({
			closure: [user],
			memberships: rows(255, user),
			identityAssignments: [],
			owners: [hold(user)],
		}),
	).toBe("ok");
	expect(
		governanceClosurePostBound({
			closure: [user],
			memberships: rows(255, user),
			identityAssignments: [],
			owners: [hold(user), hold(user, { type: "project", id: "p2" })],
		}),
	).toBe("ok");
	expect(
		governanceClosurePostBound({
			closure: [user],
			memberships: [...rows(254, user), ...rows(400, other)],
			identityAssignments: [identity(user)],
			owners: [hold(user)],
		}),
	).toBe("ok");
	expect(
		governanceClosurePostBound({
			closure: [user],
			memberships: rows(255, user),
			identityAssignments: [identity(user)],
			owners: [],
		}),
	).toEqual(exceeded);
	expect(
		governanceClosurePostBound({
			closure: [user, { type: "team", id: "shared" }],
			memberships: [...rows(200, user), ...rows(56, { type: "team", id: "shared" })],
			identityAssignments: [],
			owners: [],
		}),
	).toEqual(exceeded);
});

test("a governed revoke does not become unavailable because unrelated subjects fill the table", () => {
	const policy = definePolicy({
		resources: {
			project: { actions: ["read"] },
			document: { parent: "project", actions: ["read"] },
		},
		roles: {
			project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	});
	const bob = { type: "user", id: "bob" };
	const dan = { type: "user", id: "dan" };
	const request = {
		requester: owner,
		decisions: [{ approver: dan }],
		payload: { command: "revokeMember", target: bob, prior: { role: "viewer" } },
	} as unknown as GovernanceFoundationRequest;
	const recorded = governanceRecordInheritanceProof(request, {
		policy,
		inheritingTypes: new Set(["project", "document"]),
		chain: [{ type: "project", id: "p1" }],
		projection: {
			memberships: [
				{
					scope: { type: "project", id: "p1" },
					subject: bob,
					policyRole: "project_viewer",
					expiresAt: null,
				},
				...rows(300, other),
			],
			identityAssignments: [],
			owners: [hold(owner)],
			resourceType: "project",
		},
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
		owner,
		targetKind: "user",
		closures: new Map([
			["user\u0000bob", [bob]],
			["user\u0000dan", [dan]],
			["user\u0000owner", [owner]],
		]),
	});
	expect(recorded).toBe("ok");
	const overRequest = {
		requester: owner,
		decisions: [{ approver: dan }],
		payload: { command: "grantRole", role: "viewer", target: user },
	} as unknown as GovernanceFoundationRequest;
	const over = governanceRecordInheritanceProof(overRequest, {
		policy,
		inheritingTypes: new Set(["project", "document"]),
		chain: [{ type: "project", id: "p1" }],
		projection: {
			memberships: rows(255, user),
			identityAssignments: [],
			owners: [hold(owner)],
			resourceType: "project",
		},
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
		owner,
		targetKind: "user",
		closures: new Map([
			["user\u0000cap", [user]],
			["user\u0000dan", [dan]],
			["user\u0000owner", [owner]],
		]),
	});
	expect(over).toBe("ok");
	expect(governanceDsActorResult(overRequest, dan)).not.toBe("absent");
	expect(
		governanceAdmitInheritance(overRequest, {
			kind: "seal",
			threshold: 1,
			required: 1,
			counted: 1,
			countedApprovers: [dan],
		} as GovernanceFoundationSealDecision),
	).toEqual(exceeded);
	const missingClosure = {
		requester: owner,
		decisions: [{ approver: dan }],
		payload: { command: "grantRole", role: "viewer", target: user },
	} as unknown as GovernanceFoundationRequest;
	expect(
		governanceRecordInheritanceProof(missingClosure, {
			policy,
			inheritingTypes: new Set(["project", "document"]),
			chain: [{ type: "project", id: "p1" }],
			projection: {
				memberships: rows(1, user),
				identityAssignments: [],
				owners: [hold(owner)],
				resourceType: "project",
			},
			memberRoles: { viewer: "project_viewer" },
			ownershipRole: "project_owner",
			owner,
			targetKind: "user",
			closures: new Map<string, "unavailable" | (typeof user)[]>([
				["user\u0000cap", "unavailable"],
				["user\u0000dan", [dan]],
				["user\u0000owner", [owner]],
			]),
		}),
	).toBe("unavailable");
});

test("one approver over the bound does not veto another approver who is inside it", () => {
	const policy = definePolicy({
		resources: {
			project: { actions: ["read"] },
			document: { parent: "project", actions: ["read"] },
		},
		roles: {
			project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	});
	const bob = { type: "user", id: "bob" };
	const dan = { type: "user", id: "dan" };
	const carol = { type: "user", id: "carol" };
	const request = {
		requester: owner,
		decisions: [{ approver: carol }, { approver: dan }],
		payload: { command: "revokeMember", target: bob, prior: { role: "viewer" } },
	} as unknown as GovernanceFoundationRequest;
	expect(
		governanceRecordInheritanceProof(request, {
			policy,
			inheritingTypes: new Set(["document"]),
			chain: [{ type: "project", id: "p1" }],
			projection: {
				memberships: [
					{
						scope: { type: "project", id: "p1" },
						subject: bob,
						policyRole: "project_viewer",
						expiresAt: null,
					},
					...rows(256, carol),
				],
				identityAssignments: [],
				owners: [hold(owner)],
				resourceType: "project",
			},
			memberRoles: { viewer: "project_viewer" },
			ownershipRole: "project_owner",
			owner,
			targetKind: "user",
			closures: new Map([
				["user\u0000bob", [bob]],
				["user\u0000carol", [carol]],
				["user\u0000dan", [dan]],
				["user\u0000owner", [owner]],
			]),
		}),
	).toBe("ok");
	const seal = (
		countedApprovers: GovernanceFoundationRefLike[],
	): GovernanceFoundationSealDecision =>
		({
			kind: "seal",
			threshold: 1,
			required: 1,
			counted: countedApprovers.length,
			countedApprovers,
		}) as GovernanceFoundationSealDecision;
	type GovernanceFoundationRefLike = { type: string; id: string };
	expect(governanceDsActorResult(request, dan)).toBe("ok");
	expect(governanceDsActorResult(request, carol)).toBe("forbidden");
	expect(governanceAdmitInheritance(request, seal([dan, carol]))).toBe("ok");
	expect(governanceAdmitInheritance(request, seal([carol]))).toBe("pending");
});

test("identical resource ids stay on their own type, role map, and ownership role", () => {
	const projected = governanceProjectionFromRows({
		now: 1,
		resourceType: "project",
		memberRoles: { viewer: "project_viewer", editor: "project_editor" },
		memberships: [
			{
				resourceId: "same",
				subjectType: "user",
				subjectId: "ada",
				role: "viewer",
				expiresAt: null,
			},
		],
		identity: [],
		owners: [{ resourceId: "same", subjectType: "user", subjectId: "ada" }],
		ownershipRole: "project_owner",
		sources: [
			{
				resourceType: "document",
				memberRoles: { viewer: "document_viewer" },
				ownershipRole: "document_owner",
				memberships: [
					{
						resourceId: "same",
						subjectType: "user",
						subjectId: "bea",
						role: "viewer",
						expiresAt: null,
					},
				],
				owners: [{ resourceId: "same", subjectType: "user", subjectId: "bea" }],
			},
		],
	});
	expect(projected).not.toBe("unavailable");
	if (projected === "unavailable") return;
	expect(projected.memberships).toEqual([
		{
			scope: { type: "project", id: "same" },
			subject: { type: "user", id: "ada" },
			policyRole: "project_viewer",
			expiresAt: null,
		},
		{
			scope: { type: "document", id: "same" },
			subject: { type: "user", id: "bea" },
			policyRole: "document_viewer",
			expiresAt: null,
		},
	]);
	expect(projected.owners).toEqual([
		{
			scope: { type: "project", id: "same" },
			subject: { type: "user", id: "ada" },
			ownershipRole: "project_owner",
		},
		{
			scope: { type: "document", id: "same" },
			subject: { type: "user", id: "bea" },
			ownershipRole: "document_owner",
		},
	]);
	expect(
		governanceProjectionFromRows({
			now: 1,
			resourceType: "project",
			memberRoles: { editor: "project_editor" },
			memberships: [],
			identity: [],
			owners: [],
			sources: [
				{
					resourceType: "document",
					memberRoles: { viewer: "document_viewer" },
					ownershipRole: "document_owner",
					memberships: [
						{
							resourceId: "same",
							subjectType: "user",
							subjectId: "bea",
							role: "editor",
							expiresAt: null,
						},
					],
					owners: [],
				},
			],
		}),
	).toBe("unavailable");
});

test("document ownership of the same id does not prove the project ownership role", () => {
	const policy = definePolicy({
		resources: {
			project: { actions: ["read"] },
			document: { parent: "project", actions: ["read"] },
		},
		roles: {
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "document:read" },
				],
			},
			project_reader: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "document:read" },
				],
			},
			document_owner: {
				scope: "document",
				rules: [{ effect: "deny", permission: "document:read" }],
			},
		},
	});
	const ada = { type: "user", id: "ada" };
	const bea = { type: "user", id: "bea" };
	const request = {
		requester: { type: "user", id: "rita" },
		decisions: [],
		payload: {
			command: "transferOwnership",
			resource: { type: "project", id: "p1", incarnation: "inc-1" },
			target: bea,
			prior: { kind: "ownership", owner: ada, ownershipRevision: "rev-1" },
			formerOwner: { mode: "none" },
		},
	} as unknown as GovernanceFoundationRequest;
	expect(
		governanceRecordInheritanceProof(request, {
			policy,
			inheritingTypes: new Set(["document"]),
			chain: [{ type: "project", id: "p1" }],
			projection: {
				memberships: [
					{
						scope: { type: "project", id: "p1" },
						subject: ada,
						policyRole: "project_reader",
						expiresAt: null,
					},
				],
				identityAssignments: [],
				owners: [
					hold(ada, { type: "project", id: "p1" }, "project_owner"),
					hold(ada, { type: "document", id: "p1" }, "document_owner"),
				],
				resourceType: "project",
			},
			memberRoles: { reader: "project_reader" },
			ownershipRole: "project_owner",
			owner: ada,
			targetKind: "user",
			closures: new Map([
				["user\u0000ada", [ada]],
				["user\u0000bea", [bea]],
			]),
		}),
	).toBe("ok");
	expect(governanceDsActorResult(request, ada)).toBe("forbidden");
});
