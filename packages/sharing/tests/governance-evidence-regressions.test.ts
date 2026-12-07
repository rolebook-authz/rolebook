import { expect, test } from "bun:test";
import { definePolicy, type RolebookPolicy, type TrustedResource } from "@rolebook/core";
import {
	evaluateGovernancePartyGuards,
	governanceExcludeDsUnqualifiedParties,
	governanceInspectDecision,
	governanceLivePrior,
	governanceRoleClosure,
	governanceSealEvidence,
	type GovernanceSealFacts,
} from "../src/governance-evidence.js";
import {
	classifyGovernanceFoundationRevokedEffect,
	createGovernanceFoundationRequest,
	evaluateGovernanceFoundationSeal,
	readGovernanceFoundationClock,
	recordGovernanceFoundationDecision,
	type GovernanceFoundationRequest,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationPayload,
	type GovernanceFoundationRef,
} from "../src/governance-foundation-types.js";
import {
	governanceAdmitInheritance,
	governanceDsQuorum,
} from "../src/governance-inheritance-proof.js";
import { governanceMembershipWitnessId } from "../src/governance-rehydrate.js";

const carol: GovernanceFoundationRef = { type: "user", id: "carol" };
const dan: GovernanceFoundationRef = { type: "user", id: "dan" };
const bob: GovernanceFoundationRef = { type: "user", id: "bob" };
const now = 5_000;

test("role closure keeps one label and still marks a same-named inherited deny", () => {
	const policy = {
		roles: {
			project_viewer: {
				rules: [{ effect: "allow" }],
				inherits: ["viewer"],
			},
			viewer: {
				rules: [{ effect: "deny" }, { effect: "allow" }],
			},
		},
	} as unknown as RolebookPolicy;
	const closure = governanceRoleClosure(policy, "viewer", "project_viewer");
	if (!closure) throw new Error("missing role closure");
	expect(closure.map((entry) => entry.role)).toEqual(["viewer"]);
	expect(closure[0]?.effects).toContain("deny");
	expect(new Set(closure.map((entry) => entry.role)).size).toBe(closure.length);
	expect(classifyGovernanceFoundationRevokedEffect("viewer", closure)).toBe("deny_removing");

	const distinct = {
		roles: {
			project_viewer: {
				rules: [{ effect: "allow" }],
				inherits: ["project_blocked"],
			},
			project_blocked: { rules: [{ effect: "deny" }] },
		},
	} as unknown as RolebookPolicy;
	const inherited = governanceRoleClosure(distinct, "viewer", "project_viewer");
	expect(inherited?.map((entry) => entry.role)).toEqual(["viewer", "project_blocked"]);
	expect(classifyGovernanceFoundationRevokedEffect("viewer", inherited)).toBe("deny_removing");
});

test("missing sharing revision is unavailable and is not replaced", () => {
	const command = { command: "grantRole" } as unknown as GovernanceFoundationPayload;
	for (const sharingRevision of ["unavailable", ""] as const) {
		expect(
			evaluateGovernancePartyGuards({
				facts: {
					memberships: [],
					owner: { type: "user", id: "owner" },
					sharingRevision,
					now,
				} as unknown as GovernanceSealFacts,
				party: carol,
				partyRole: "approver",
				command,
				trusted: {} as TrustedResource,
			}),
		).toBe("unavailable");
	}
});

test("expired and missing memberships are a readable absence", () => {
	const expired = { subject: bob, role: "viewer", expiresAt: now };
	const future = { subject: bob, role: "editor", expiresAt: now + 1 };
	const grant = { command: "grantRole", target: bob } as GovernanceFoundationPayload;
	const change = { command: "changeRole", target: bob } as GovernanceFoundationPayload;
	const revoke = { command: "revokeMember", target: bob } as GovernanceFoundationPayload;
	expect(governanceLivePrior(grant, [expired], "unavailable", "unavailable", now)).toEqual({
		kind: "absent",
	});
	expect(governanceLivePrior(change, [expired], "unavailable", "rev", now)).toEqual({
		kind: "absent",
	});
	expect(governanceLivePrior(revoke, [], "unavailable", "rev", now)).toEqual({ kind: "absent" });
	expect(governanceLivePrior(change, [expired, future], "unavailable", "rev", now)).toMatchObject({
		kind: "membership",
		role: "editor",
		expiresAt: now + 1,
	});
	expect(
		governanceLivePrior(
			change,
			[{ subject: bob, role: "viewer", expiresAt: 1.5 }],
			"unavailable",
			"rev",
			now,
		),
	).toBe("unavailable");
	const transfer = { command: "transferOwnership", target: bob } as GovernanceFoundationPayload;
	expect(governanceLivePrior(transfer, [], bob, "unavailable", now)).toBe("unavailable");
	expect(governanceLivePrior(transfer, [], bob, "", now)).toBe("unavailable");
});

test("DS-unqualified approvers leave the seal parties when survivors meet quorum", () => {
	const party = (
		approver: GovernanceFoundationRef,
		ds: "ok" | "forbidden" | "unavailable",
		foundationQualified = true,
	) => ({
		approver,
		closure: [approver] as const,
		eligibility: "eligible" as const,
		guards: { "management.members": "ALLOWED" },
		decision: "approve" as const,
		ds,
		foundationQualified,
	});
	expect(
		governanceExcludeDsUnqualifiedParties({
			required: 1,
			parties: [party(carol, "forbidden"), party(dan, "ok")],
		}).map((entry) => entry.approver.id),
	).toEqual(["dan"]);
	expect(
		governanceExcludeDsUnqualifiedParties({
			required: 1,
			parties: [party(carol, "unavailable"), party(dan, "ok")],
		}).map((entry) => entry.approver.id),
	).toEqual(["dan"]);
	const stillNeeded = governanceExcludeDsUnqualifiedParties({
		required: 2,
		parties: [party(dan, "ok"), party(carol, "unavailable")],
	});
	expect(stillNeeded.map((entry) => entry.approver.id)).toEqual(["dan", "carol"]);
	expect(stillNeeded[1]?.eligibility).toBe("unavailable");
	expect(
		governanceExcludeDsUnqualifiedParties({
			required: 1,
			parties: [party(carol, "forbidden")],
		}),
	).toEqual([]);
});

test("DS quorum counts only passing approvers and blocks on unresolved proof only when short", () => {
	const actor = (id: string) => (approver: GovernanceFoundationRef) =>
		approver.id === id ? ("forbidden" as const) : ("ok" as const);
	expect(
		governanceDsQuorum({
			required: 1,
			countedApprovers: [carol, dan],
			actor: actor("carol"),
		}),
	).toBe("ok");
	expect(
		governanceDsQuorum({
			required: 1,
			countedApprovers: [carol],
			actor: () => "forbidden",
		}),
	).toBe("pending");
	expect(
		governanceDsQuorum({
			required: 2,
			countedApprovers: [carol, dan],
			actor: actor("carol"),
		}),
	).toBe("pending");
	expect(
		governanceDsQuorum({
			required: 1,
			countedApprovers: [carol, dan],
			actor: (approver) => (approver.id === "carol" ? "unavailable" : "ok"),
		}),
	).toBe("ok");
	expect(
		governanceDsQuorum({
			required: 2,
			countedApprovers: [carol, dan],
			actor: (approver) => (approver.id === "carol" ? "unavailable" : "ok"),
		}),
	).toBe("unavailable");
});

const sealPolicy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "transfer_ownership"] },
		document: { parent: "project", actions: ["read"] },
	},
	roles: {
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
const sealPair = {
	policyRevision: "pol-1",
	tenantRoleRevision: "roles-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rule-rev-1",
};
const sealClock = readGovernanceFoundationClock(() => now);

function opened(requestId: string, payload: object): GovernanceFoundationRequest {
	const created = createGovernanceFoundationRequest({
		tenantId: "tenant-w",
		requestId,
		executionKey: `exec-${requestId}`,
		requester: { type: "user", id: "rita" },
		payload,
		policyRolePair: sealPair,
		threshold: 1,
		deadline: 9_000,
		restoreEpoch: "epoch-1",
	});
	if (!created.ok) throw new Error(created.disposition);
	return created.request;
}

function withDecision(
	request: GovernanceFoundationRequest,
	approver: GovernanceFoundationRef,
	decision: "approve" | "reject",
): GovernanceFoundationRequest {
	const next = recordGovernanceFoundationDecision(request, {
		expectedRevision: request.revision,
		approver,
		decision,
		payloadDigest: request.payloadDigest,
		policyRolePair: request.policyRolePair,
		principalClosure: [approver],
		now: sealClock,
	});
	if (!next.ok) throw new Error(next.reason);
	return next.request;
}

function sealFacts(
	eligibility: (id: string) => "eligible" | "ineligible" | "unavailable",
): GovernanceSealFacts {
	return {
		now,
		policy: { pair: sealPair, threshold: 1 },
		incarnation: "inc-1",
		memberships: [],
		owner: dan,
		sharingRevision: "rev-1",
		targetEligibility: "eligible",
		targetKind: "user",
		partyEligibility: async (subject) => eligibility(subject.id),
		groupGraphBound: true,
		inheritingTypes: new Set(["document"]),
		projection: {
			memberships: [],
			identityAssignments: [],
			owners: [
				{
					scope: { type: "project", id: "p1" },
					subject: dan,
					ownershipRole: "project_owner",
				},
			],
			resourceType: "project",
		},
		principalClosure: async (subject) => [{ type: subject.type, id: subject.id }],
		policyDocument: sealPolicy,
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
		management: { members: "project:manage_members", ownership: "project:transfer_ownership" },
		resource: { type: "project", id: "p1" },
		parents: [],
		attributes: {},
	};
}

const grantPayload = {
	version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	command: "grantRole",
	tenantId: "tenant-w",
	resource: { type: "project", id: "p1", incarnation: "inc-1" },
	target: bob,
	role: "viewer",
	expiresAt: null,
	prior: { kind: "absent" },
};

test("an unresolved extra approval does not block a fully qualified approver", async () => {
	const request = withDecision(
		withDecision(opened("req-seal", grantPayload), dan, "approve"),
		carol,
		"approve",
	);
	const evidence = await governanceSealEvidence(
		request,
		sealFacts((id) => (id === "carol" ? "unavailable" : "eligible")),
	);
	expect(evidence).not.toBe("unavailable");
	if (evidence === "unavailable") return;
	const decision = evaluateGovernanceFoundationSeal(request, evidence);
	expect(decision.kind).toBe("seal");
	if (decision.kind !== "seal") return;
	expect(decision.countedApprovers.map((approver) => approver.id)).toEqual(["dan"]);
});

test("a rejection with unreadable eligibility stays fail-closed", async () => {
	const request = withDecision(
		withDecision(opened("req-reject", grantPayload), carol, "reject"),
		dan,
		"approve",
	);
	expect(
		await governanceSealEvidence(
			request,
			sealFacts((id) => (id === "carol" ? "unavailable" : "eligible")),
		),
	).toBe("unavailable");
});

test("a qualified rejection still rejects when another approver is sufficient", async () => {
	const request = withDecision(
		withDecision(opened("req-qualified-reject", grantPayload), dan, "reject"),
		carol,
		"approve",
	);
	const evidence = await governanceSealEvidence(
		request,
		sealFacts(() => "eligible"),
	);
	expect(evidence).not.toBe("unavailable");
	if (evidence === "unavailable") return;
	expect(evaluateGovernanceFoundationSeal(request, evidence).kind).toBe("reject");
});

test("an unreadable transfer sponsor stays fail-closed", async () => {
	const eve: GovernanceFoundationRef = { type: "user", id: "eve" };
	const request = withDecision(
		withDecision(
			opened("req-sponsor", {
				version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
				command: "transferOwnership",
				tenantId: "tenant-w",
				resource: { type: "project", id: "p1", incarnation: "inc-1" },
				target: bob,
				formerOwner: { mode: "none" },
				prior: { kind: "ownership", owner: dan, ownershipRevision: "rev-1" },
			}),
			dan,
			"approve",
		),
		eve,
		"approve",
	);
	expect(
		await governanceSealEvidence(
			request,
			sealFacts((id) => (id === "dan" ? "unavailable" : "eligible")),
		),
	).toBe("unavailable");
});

test("removing a field-limited role retains fact proof without requiring its field ceiling", async () => {
	const facts = sealFacts(() => "eligible");
	const limitedPolicy = definePolicy({
		resources: sealPolicy.resources,
		roles: {
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:manage_members" },
					{ effect: "allow", permission: "project:transfer_ownership" },
				],
			},
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			project_limited: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read", fields: ["id"] }],
			},
		},
	});
	const prior = {
		kind: "membership",
		membershipId: governanceMembershipWitnessId(bob),
		role: "limited",
		expiresAt: null,
	};
	for (const command of ["revokeMember", "changeRole"] as const) {
		const { role: _role, expiresAt: _expiresAt, ...base } = grantPayload;
		const request = withDecision(
			opened(`req-field-${command}`, {
				...base,
				...(command === "changeRole" ? { role: "viewer", expiresAt: null } : {}),
				command,

				prior,
			}),
			dan,
			"approve",
		);
		const memberships = [{ subject: bob, role: "limited", expiresAt: null }];
		const evidence = await governanceSealEvidence(request, {
			...facts,
			policyDocument: limitedPolicy,
			memberRoles: { ...facts.memberRoles, limited: "project_limited" },
			memberships,
			projection: {
				...facts.projection,
				memberships: [
					{
						scope: { type: "project", id: "p1" },
						subject: bob,
						policyRole: "project_limited",
						expiresAt: null,
					},
				],
			},
		});
		expect(evidence).not.toBe("unavailable");
		if (evidence === "unavailable") throw new Error("missing field-removal evidence");
		expect(evaluateGovernanceFoundationSeal(request, evidence).kind).toBe("seal");
	}
});

test("an owner recovering a local deny stays bound by a deny on its parent", async () => {
	const facts = sealFacts(() => "eligible");
	const policy = definePolicy({
		resources: {
			...sealPolicy.resources,
			project: { ...sealPolicy.resources.project, recursive: true },
		},
		roles: {
			...sealPolicy.roles,
			blocked: {
				scope: "project",
				rules: [{ effect: "deny", permission: "project:manage_members" }],
			},
		},
	} as never);
	const scope = facts.resource;
	const parent = { type: "project", id: "parent" };
	const prior = {
		kind: "membership",
		membershipId: governanceMembershipWitnessId(dan),
		role: "blocked",
		expiresAt: null,
	};
	const { role: _role, expiresAt: _end, ...base } = grantPayload;
	for (const scenario of [
		"eligible",
		"ineligible",
		"unavailable",
		"overflow",
		"ancestor deny",
	] as const) {
		const request = {
			...opened("recover", { ...base, command: "revokeMember", target: dan, prior }),
			requester: dan,
		};
		const evidence = await governanceSealEvidence(request, {
			...facts,
			partyEligibility: async () =>
				scenario === "ineligible" || scenario === "unavailable" ? scenario : "eligible",
			policyDocument: policy,
			parents: [parent],
			inheritingTypes: new Set(["project"]),
			memberRoles: { ...facts.memberRoles, blocked: "blocked" },
			memberships: [{ subject: dan, role: "blocked", expiresAt: null }],
			projection: {
				...facts.projection,
				identityAssignments:
					scenario === "overflow"
						? Array.from({ length: 256 }, (_, n) => ({
								role: "project_owner",
								subject: dan,
								scope: { resource: { type: "project", id: `s${n}` }, appliesTo: "self" as const },
							}))
						: [],
				lockedResource: { parents: [parent], attributes: {}, hierarchyRevision: "1" },
				memberships: (scenario === "ancestor deny" ? [scope, parent] : [scope]).map((scope) => ({
					scope,
					subject: dan,
					policyRole: "blocked",
					expiresAt: null,
				})),
			},
		});
		expect(evidence).not.toBe("unavailable");
		const admission = governanceAdmitInheritance(request, {
			kind: "seal",
			required: 0,
			countedApprovers: [],
		} as never);
		expect(admission).toEqual(
			scenario === "ancestor deny"
				? { kind: "forbidden", code: "EXPLICIT_DENY" }
				: scenario === "unavailable"
					? "unavailable"
					: scenario === "eligible"
						? "ok"
						: {
								kind: scenario === "overflow" ? "noncompliance" : "forbidden",
								code: "NOT_GRANTED",
							},
		);
	}
});

test("governanceInspectDecision allows only what Core grants and is unavailable on unreadable facts", async () => {
	const facts = sealFacts(() => "eligible");
	expect(await governanceInspectDecision(facts, dan, "project:manage_members", "tenant-w")).toBe(
		"allowed",
	);
	expect(await governanceInspectDecision(facts, bob, "project:manage_members", "tenant-w")).toBe(
		"denied",
	);
	expect(await governanceInspectDecision(facts, dan, "", "tenant-w")).toBe("unavailable");
	expect(
		await governanceInspectDecision(
			{ ...facts, memberships: "unavailable" },
			dan,
			"project:read",
			"tenant-w",
		),
	).toBe("unavailable");
	expect(
		await governanceInspectDecision(
			{ ...facts, principalClosure: async () => "unavailable" },
			dan,
			"project:read",
			"tenant-w",
		),
	).toBe("unavailable");
	expect(
		await governanceInspectDecision(
			{ ...facts, principalClosure: async () => [bob] },
			dan,
			"project:read",
			"tenant-w",
		),
	).toBe("unavailable");
	expect(
		await governanceInspectDecision(
			{
				...facts,
				principalClosure: async () => {
					throw new Error("down");
				},
			},
			dan,
			"project:read",
			"tenant-w",
		),
	).toBe("unavailable");
});

test("governanceInspectDecision is unavailable when the inspection rules read session or request facts", async () => {
	const sessionPolicy = definePolicy({
		resources: { project: { actions: ["read", "manage_members", "transfer_ownership", "govern"] } },
		roles: {
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:manage_members" },
					{ effect: "allow", permission: "project:transfer_ownership" },
					// Absent from the bound context, so this allow would pass on stripped facts.
					{
						effect: "allow",
						permission: "project:govern",
						where: { fact: "context.session.active", operator: "exists", value: false },
					},
					// A deny the bound context cannot see: it must not leave the allow standing.
					{
						effect: "deny",
						permission: "project:read",
						where: { fact: "context.request.risk", operator: "equals", value: "high" },
					},
				],
			},
		},
	});
	const facts = { ...sealFacts(() => "eligible"), policyDocument: sessionPolicy };
	expect(await governanceInspectDecision(facts, dan, "project:govern", "tenant-w")).toBe(
		"unavailable",
	);
	expect(await governanceInspectDecision(facts, dan, "project:read", "tenant-w")).toBe(
		"unavailable",
	);
	// As in the party guards, a matching role that reads a session or request fact anywhere is not
	// provable from these facts, whichever of its permissions is inspected.
	expect(await governanceInspectDecision(facts, dan, "project:manage_members", "tenant-w")).toBe(
		"unavailable",
	);
	// The same permission under the fact-free policy is decided; a malformed permission is not.
	expect(
		await governanceInspectDecision(
			sealFacts(() => "eligible"),
			dan,
			"project:read",
			"tenant-w",
		),
	).toBe("allowed");
	expect(await governanceInspectDecision(facts, dan, "govern", "tenant-w")).toBe("unavailable");
});
