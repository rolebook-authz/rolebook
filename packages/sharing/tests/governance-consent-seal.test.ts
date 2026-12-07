/**
 * Owner-requested transfer seal, and the primary ownership-role fallback with a group target.
 */
import { expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import { governanceSealEvidence } from "../src/governance-evidence.js";
import {
	createGovernanceFoundationRequest,
	governanceFoundationConsentStanding,
	governanceFoundationExecutionKey,
	readGovernanceFoundationClock,
	recordGovernanceFoundationDecision,
	type GovernanceFoundationSealDecision,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationRef,
	type GovernanceFoundationRequest,
} from "../src/governance-foundation-types.js";
import {
	governanceActorKey,
	governanceAdmitInheritance,
	governanceDsActorResult,
	governanceProjectionFromRows,
	governanceRecordInheritanceProof,
	type GovernanceInheritanceRecord,
	type GovernanceProjection,
} from "../src/governance-inheritance-proof.js";
import { createGovernanceFactAuthority } from "../src/governance-session-facts.js";

const TENANT = "t1";
const PAIR = {
	policyRevision: "p7",
	tenantRoleRevision: "tr-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "g3",
};
const ALICE: GovernanceFoundationRef = { type: "user", id: "alice" };
const CAROL: GovernanceFoundationRef = { type: "user", id: "carol" };
const BOB: GovernanceFoundationRef = { type: "user", id: "bob" };
const OWEN: GovernanceFoundationRef = { type: "user", id: "owen" };
const GROUP: GovernanceFoundationRef = { type: "group", id: "g1" };
const NOW = 1_700_000_000_000;
const VERSION = "inc-1";
const SHARING_REVISION = "9";

const POLICY = definePolicy({
	resources: {
		project: {
			actions: ["read", "comment", "update", "manage_members", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:comment" },
				{ effect: "allow", permission: "project:update" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:comment" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_viewer: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "deny", permission: "project:manage_members" },
			],
		},
	},
});

const DOCUMENT = definePolicy({
	resources: {
		project: { actions: ["read"] },
		document: { parent: "project", actions: ["read"] },
	},
	roles: {
		document_owner: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		project_owner: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});

const createdAuthority = createGovernanceFactAuthority({
	identity: "complete",
	resource: "complete",
	durableContext: ["tenant", "sharing"],
	resourceAttributes: {},
	tenantId: TENANT,
	sharingRevision: SHARING_REVISION,
});
if (createdAuthority === "unavailable") throw new Error("fact authority was unavailable");
const AUTHORITY = createdAuthority;

function requestOf(
	requestId: string,
	requester: GovernanceFoundationRef,
	payload: unknown,
	ownerAuthorization?: Readonly<Record<string, unknown>>,
): GovernanceFoundationRequest {
	const created = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId,
		executionKey: governanceFoundationExecutionKey(TENANT, requestId),
		requester: { ...requester },
		payload,
		policyRolePair: { ...PAIR },
		threshold: 1,
		deadline: 10_000,
		restoreEpoch: "epoch-1",
		...(ownerAuthorization === undefined ? {} : { ownerAuthorization }),
	});
	if (!created.ok) throw new Error(`fixture request refused: ${created.disposition}`);
	return created.request;
}

function approve(request: GovernanceFoundationRequest, approver: GovernanceFoundationRef) {
	const recorded = recordGovernanceFoundationDecision(request, {
		expectedRevision: request.revision,
		approver: { ...approver },
		decision: "approve",
		payloadDigest: request.payloadDigest,
		policyRolePair: { ...request.policyRolePair },
		principalClosure: [{ ...approver }],
		now: readGovernanceFoundationClock(() => 600),
	});
	if (!recorded.ok) throw new Error(`decision fixture refused: ${recorded.reason}`);
	return recorded.request;
}

function sealDecision(approver: GovernanceFoundationRef): GovernanceFoundationSealDecision {
	return {
		kind: "seal",
		threshold: 1,
		required: 1,
		counted: 1,
		countedApprovers: [{ type: approver.type, id: approver.id }],
	};
}

function projectOf(value: GovernanceProjection | "unavailable"): GovernanceProjection {
	if (value === "unavailable") throw new Error("projection was unavailable");
	return value;
}

test("an owner-requested transfer keeps durable consent and the counted approver", async () => {
	const request = approve(
		requestOf(
			"proof-owner-seal",
			OWEN,
			{
				version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
				command: "transferOwnership",
				tenantId: TENANT,
				resource: { type: "project", id: "p1", incarnation: VERSION },
				target: { ...BOB },
				formerOwner: { mode: "none" },
				prior: { kind: "ownership", owner: { ...OWEN }, ownershipRevision: "or-1" },
			},
			{
				now: readGovernanceFoundationClock(() => 500),
				eligibility: "eligible",
				guards: {
					"management.ownership": "ALLOWED",
					"ownership.post_state": "ALLOWED",
				},
			},
		),
		CAROL,
	);
	expect(governanceFoundationConsentStanding(request)).toBe("valid");
	const evidence = await governanceSealEvidence(request, {
		now: NOW,
		policy: { pair: { ...PAIR }, threshold: 1 },
		incarnation: VERSION,
		memberships: [],
		owner: { ...OWEN },
		sharingRevision: SHARING_REVISION,
		targetEligibility: "eligible",
		targetKind: "user",
		partyEligibility: async () => "eligible",
		groupGraphBound: true,
		inheritingTypes: new Set<string>(),
		projection: projectOf(
			governanceProjectionFromRows({
				now: NOW,
				resourceType: "project",
				memberRoles: { editor: "project_editor", viewer: "project_viewer" },
				ownershipRole: "project_owner",
				memberships: [],
				identity: [
					{
						subjectType: "user",
						subjectId: "carol",
						role: "project_owner",
						scopeType: "project",
						scopeId: "p1",
						appliesTo: "self",
					},
				],
				owners: [{ resourceId: "p1", subjectType: "user", subjectId: "owen" }],
				lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
			}),
		),
		principalClosure: async (subject) => [{ type: subject.type, id: subject.id }],
		policyDocument: POLICY,
		memberRoles: { editor: "project_editor" },
		ownershipRole: "project_owner",
		management: {
			members: "project:manage_members",
			ownership: "project:transfer_ownership",
		},
		resource: { type: "project", id: "p1" },
		factAuthority: AUTHORITY,
		lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
	});
	if (evidence === "unavailable") throw new Error("owner transfer evidence was unavailable");
	expect(governanceFoundationConsentStanding(request)).toBe("valid");
	expect(evidence.owner).toEqual({
		eligibility: "eligible",
		guards: {
			"management.ownership": "ALLOWED",
			"ownership.post_state": "ALLOWED",
		},
	});
	expect(evidence.parties).toEqual([
		{
			approver: { type: "user", id: "carol" },
			closure: [{ type: "user", id: "carol" }],
			eligibility: "eligible",
			guards: { "management.ownership": "ALLOWED" },
		},
	]);
});

test("a missing ownership role uses the primary role, and a group target in the owner closure is excluded", () => {
	const documentTransfer = (requestId: string) =>
		requestOf(requestId, ALICE, {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "transferOwnership",
			tenantId: TENANT,
			resource: { type: "document", id: "d1", incarnation: VERSION },
			target: { ...BOB },
			formerOwner: { mode: "none" },
			prior: { kind: "ownership", owner: { ...OWEN }, ownershipRevision: "or-1" },
		});
	const documentProof = (ownershipRole: string | undefined): GovernanceInheritanceRecord => ({
		policy: DOCUMENT,
		inheritingTypes: new Set(["document"]),
		chain: [
			{ type: "document", id: "d1" },
			{ type: "project", id: "p1" },
		],
		projection: {
			memberships: [],
			identityAssignments: [],
			owners: [
				{
					scope: { type: "document", id: "d1" },
					subject: { ...OWEN },
					...(ownershipRole === undefined ? {} : { ownershipRole }),
				},
				{
					scope: { type: "document", id: "d2" },
					subject: { ...OWEN },
					...(ownershipRole === undefined ? {} : { ownershipRole }),
				},
			],
			resourceType: "document",
		},
		memberRoles: {},
		ownershipRole: "document_owner",
		owner: { ...OWEN },
		targetKind: "user",
		closures: new Map([
			[governanceActorKey(OWEN), [{ ...OWEN }]],
			[governanceActorKey(BOB), [{ ...BOB }]],
		]),
	});
	const bare = documentTransfer("proof-primary-role");
	const explicit = documentTransfer("proof-stored-role");
	expect(governanceRecordInheritanceProof(bare, documentProof(undefined))).toBe("ok");
	expect(governanceRecordInheritanceProof(explicit, documentProof("document_owner"))).toBe("ok");
	expect(governanceDsActorResult(bare, OWEN)).toBe("ok");
	expect(governanceDsActorResult(explicit, OWEN)).toBe("ok");

	const revokeGroup = (requestId: string) =>
		approve(
			requestOf(requestId, ALICE, {
				version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
				command: "revokeMember",
				tenantId: TENANT,
				resource: { type: "project", id: "p1", incarnation: VERSION },
				target: { ...GROUP },
				prior: { kind: "membership", membershipId: "m1", role: "viewer", expiresAt: null },
			}),
			CAROL,
		);
	const viewerProjection: GovernanceProjection = {
		memberships: [
			{
				scope: { type: "project", id: "p1" },
				subject: { ...GROUP },
				policyRole: "project_viewer",
				expiresAt: null,
			},
		],
		identityAssignments: [],
		owners: [],
		resourceType: "project",
	};
	const admitGroup = (requestId: string, ownerClosure: readonly GovernanceFoundationRef[]) => {
		const request = revokeGroup(requestId);
		expect(
			governanceRecordInheritanceProof(request, {
				policy: POLICY,
				inheritingTypes: new Set<string>(),
				chain: [{ type: "project", id: "p1" }],
				projection: viewerProjection,
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				owner: { ...OWEN },
				targetKind: "group",
				closures: new Map([
					[governanceActorKey(CAROL), [{ ...CAROL }]],
					[governanceActorKey(OWEN), ownerClosure],
				]),
			}),
		).toBe("ok");
		expect(governanceDsActorResult(request, CAROL)).toBe("ok");
		return governanceAdmitInheritance(request, sealDecision(CAROL));
	};
	expect(admitGroup("proof-group-inside", [{ ...OWEN }, { ...GROUP }])).toEqual({
		kind: "forbidden",
		code: "EXPLICIT_DENY",
	});
	expect(admitGroup("proof-group-outside", [{ ...OWEN }])).toBe("pending");
});
