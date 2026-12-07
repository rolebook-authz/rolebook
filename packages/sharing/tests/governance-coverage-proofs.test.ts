import { expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	trustedResource,
	type RoleAssignment,
} from "@rolebook/core";
import { identityEnd, identityExpiryKey } from "../src/delegation.js";
import {
	evaluateGovernancePartyGuards,
	governanceEvidenceUnconfirmed,
	governanceLivePrior,
	governanceOwnerGuards,
	governanceSealEvidence,
	type GovernanceLiveMembership,
	type GovernanceSealFacts,
} from "../src/governance-evidence.js";
import {
	createGovernanceFoundationRequest,
	evaluateGovernanceFoundationSeal,
	governanceFoundationDecisionAdmission,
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
	governanceAdmitInheritance,
	governanceActorKey,
	governanceBindFlatSessionProof,
	governanceDsActorResult,
	governancePrincipalsFromLineage,
	governanceProjectionFromRows,
	governanceRecordInheritanceProof,
	type GovernanceInheritanceRecord,
	type GovernanceProjection,
} from "../src/governance-inheritance-proof.js";
import {
	GOVERNANCE_LOCK_RANKS,
	GovernanceLockRestart,
	createGovernanceLockLedger,
	withGovernanceLockRestart,
	type GovernanceLockRank,
} from "../src/governance-lock-order.js";
import { governanceMembershipWitnessId } from "../src/governance-rehydrate.js";
import {
	createGovernanceFactAuthority,
	governanceSessionFactFree,
	governanceSessionFreeAttributes,
} from "../src/governance-session-facts.js";
import {
	createGovernedSharing,
	transactionHierarchyRuntime,
	governanceRuntimeBinding,
	type GovernanceAttachment,
	type GovernanceSession,
	type TransactionPolicyState,
} from "../src/governance.js";
import type { GroupLineageResolution } from "../src/group-graph-resolver.js";
/**
 * Transaction-local proofs, live evidence classification, and the bounded lock helper.
 * Status strings owned by the standing and registry suites are left to those tests.
 */
import { TEST_GOVERNANCE_LISTING } from "./governance-listing-fixture.js";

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
const ADA: GovernanceFoundationRef = { type: "user", id: "ada" };
const NOW = 1_700_000_000_000;
const VERSION = "inc-1";
const SHARING_REVISION = "9";
const MEMBER_ROLES = { editor: "project_editor", viewer: "project_viewer" };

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

function resource() {
	return { type: "project", id: "p1", incarnation: VERSION };
}

function open(requestId: string, payload: unknown): GovernanceFoundationRequest {
	const created = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId,
		executionKey: governanceFoundationExecutionKey(TENANT, requestId),
		requester: { ...ALICE },
		payload,
		policyRolePair: { ...PAIR },
		threshold: 1,
		deadline: 10_000,
		restoreEpoch: "epoch-1",
	});
	if (!created.ok) throw new Error(`fixture request refused: ${created.disposition}`);
	return created.request;
}

function grant(requestId: string) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "grantRole",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		role: "editor",
		expiresAt: null,
		prior: { kind: "absent" },
	});
}

function change(requestId: string, priorRole: string) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "changeRole",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		role: "editor",
		expiresAt: null,
		prior: { kind: "membership", membershipId: "m1", role: priorRole, expiresAt: null },
	});
}

function revoke(requestId: string) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "revokeMember",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		prior: { kind: "membership", membershipId: "m1", role: "viewer", expiresAt: null },
	});
}

function transfer(
	requestId: string,
	formerOwner: { mode: "none" } | { mode: "role"; role: string },
) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "transferOwnership",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		formerOwner,
		prior: { kind: "ownership", owner: { ...OWEN }, ownershipRevision: "or-1" },
	});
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

function projected(value: GovernanceProjection | "unavailable"): GovernanceProjection {
	if (value === "unavailable") throw new Error("projection was unavailable");
	return value;
}

function projectRows(overrides: Partial<Parameters<typeof governanceProjectionFromRows>[0]> = {}) {
	return governanceProjectionFromRows({
		now: NOW,
		resourceType: "project",
		memberRoles: MEMBER_ROLES,
		memberships: [],
		identity: [],
		owners: [],
		...overrides,
	});
}

function closedLineage(): GroupLineageResolution {
	return { ok: false, cause: "lineage_invalid" };
}

function openLineage(
	groups: readonly { readonly type: string; readonly id: string }[],
): GroupLineageResolution {
	return {
		ok: true,
		graph: groups.length === 0 ? "absent" : "active",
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
}

function restartOf(run: () => void): GovernanceLockRestart {
	try {
		run();
	} catch (error) {
		if (error instanceof GovernanceLockRestart) return error;
		throw error;
	}
	throw new Error("lock hold succeeded");
}

async function restartFrom(
	work: () => Promise<unknown>,
	bound?: number,
): Promise<GovernanceLockRestart> {
	try {
		await withGovernanceLockRestart(work, bound);
	} catch (error) {
		if (error instanceof GovernanceLockRestart) return error;
		throw error;
	}
	throw new Error("lock restart was not raised");
}

function assignment(subject: GovernanceFoundationRef, role: string): RoleAssignment {
	return {
		subject: { type: subject.type, id: subject.id },
		role,
		scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" },
	} as RoleAssignment;
}

function proofInput(
	projection: GovernanceProjection,
	owner: GovernanceFoundationRef,
	closures: ReadonlyMap<string, readonly GovernanceFoundationRef[] | "unavailable">,
): GovernanceInheritanceRecord {
	return {
		policy: POLICY,
		inheritingTypes: new Set<string>(),
		chain: [{ type: "project", id: "p1" }],
		projection,
		memberRoles: MEMBER_ROLES,
		ownershipRole: "project_owner",
		owner,
		targetKind: "user",
		closures,
	};
}

function emptyProjection(): GovernanceProjection {
	return {
		memberships: [],
		identityAssignments: [],
		owners: [],
		resourceType: "project",
	};
}

function facts(input: {
	readonly projection: GovernanceProjection;
	readonly memberships: readonly GovernanceLiveMembership[];
	readonly owner?: GovernanceFoundationRef;
	readonly lockedResource?: GovernanceSealFacts["lockedResource"];
	readonly policyDocument?: GovernanceSealFacts["policyDocument"];
	readonly memberRoles?: GovernanceSealFacts["memberRoles"];
	readonly ownershipRole?: string;
	readonly management?: GovernanceSealFacts["management"];
	readonly resource?: GovernanceSealFacts["resource"];
	readonly factAuthority?: GovernanceSealFacts["factAuthority"];
	readonly inheritingTypes?: GovernanceSealFacts["inheritingTypes"];
}): GovernanceSealFacts {
	return {
		now: NOW,
		policy: { pair: { ...PAIR }, threshold: 1 },
		incarnation: VERSION,
		memberships: input.memberships,
		owner: input.owner ?? { ...OWEN },
		sharingRevision: SHARING_REVISION,
		targetEligibility: "eligible",
		targetKind: "user",
		partyEligibility: async () => "eligible",
		groupGraphBound: true,
		inheritingTypes: input.inheritingTypes ?? new Set<string>(),
		projection: input.projection,
		principalClosure: async (subject) => [{ type: subject.type, id: subject.id }],
		policyDocument: input.policyDocument ?? POLICY,
		memberRoles: input.memberRoles ?? MEMBER_ROLES,
		ownershipRole: input.ownershipRole ?? "project_owner",
		management: input.management ?? {
			members: "project:manage_members",
			ownership: "project:transfer_ownership",
		},
		resource: input.resource ?? { type: "project", id: "p1" },
		factAuthority: input.factAuthority ?? AUTHORITY,
		...(input.lockedResource === undefined ? {} : { lockedResource: input.lockedResource }),
	};
}

function trust(parents: readonly { readonly type: string; readonly id: string }[] = []) {
	return trustedResource({ type: "project", id: "p1" }, parents, {});
}

test("monotone lock ranks hold, and an identical key is the same lock", () => {
	const ledger = createGovernanceLockLedger();
	let held = 0;
	for (const rank of GOVERNANCE_LOCK_RANKS) {
		ledger.hold(rank, "tenant");
		ledger.hold(rank, "tenant");
		held += 1;
	}
	ledger.hold("outcome", "receipt");
	expect(held).toBe(GOVERNANCE_LOCK_RANKS.length);
	expect(GOVERNANCE_LOCK_RANKS[0]).toBe("B");
	expect(GOVERNANCE_LOCK_RANKS[GOVERNANCE_LOCK_RANKS.length - 1]).toBe("outcome");
});

test("a lower rank, an empty key, and an unknown rank restart the attempt", () => {
	const ledger = createGovernanceLockLedger();
	ledger.hold("outcome", "receipt");
	const lower = restartOf(() => ledger.hold("B", "tenant"));
	expect(lower.lockKey).toBe("B:tenant");
	expect(lower.code).toBe("GOVERNANCE_LOCK_RESTART");
	expect(lower.name).toBe("GovernanceLockRestart");
	expect(lower.message).toBe("Governance lock order restart");

	const empty = restartOf(() => createGovernanceLockLedger().hold("request", ""));
	expect(empty.lockKey).toBe("");
	const unknown = restartOf(() =>
		createGovernanceLockLedger().hold("lock" as unknown as GovernanceLockRank, "tenant"),
	);
	expect(unknown.lockKey).toBe("tenant");
});

test("a rolled-back lower rank is retried, and a bounded restart escapes", async () => {
	const held: string[] = [];
	let attempts = 0;
	const finished = await withGovernanceLockRestart(async () => {
		attempts += 1;
		const ledger = createGovernanceLockLedger();
		if (attempts === 1) {
			ledger.hold("outcome", "receipt");
			ledger.hold("B", "tenant");
		}
		ledger.hold("B", "tenant");
		ledger.hold("B", "tenant");
		held.push("B");
		ledger.hold("outcome", "receipt");
		held.push("outcome");
		return "committed";
	});
	expect(finished).toBe("committed");
	expect(attempts).toBe(2);
	expect(held).toEqual(["B", "outcome"]);

	let exhausted = 0;
	const escaped = await restartFrom(async () => {
		exhausted += 1;
		const ledger = createGovernanceLockLedger();
		ledger.hold("outcome", "receipt");
		ledger.hold("B", "tenant");
	}, 1);
	expect(exhausted).toBe(2);
	expect(escaped.lockKey).toBe("B:tenant");

	let once = 0;
	const immediate = await restartFrom(async () => {
		once += 1;
		const ledger = createGovernanceLockLedger();
		ledger.hold("G", "graph");
		ledger.hold("B", "tenant");
	}, 0);
	expect(once).toBe(1);
	expect(immediate.lockKey).toBe("B:tenant");

	expect(await withGovernanceLockRestart(async () => "held", 0)).toBe("held");
	expect(await withGovernanceLockRestart(async () => "held", 8)).toBe("held");
	for (const bound of [9, -1, 1.5]) {
		let caught: unknown;
		try {
			await withGovernanceLockRestart(async () => "skipped", bound);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(RangeError);
		if (!(caught instanceof RangeError)) throw new Error("restart bound was accepted");
		expect(caught.message).toBe("Governance lock restart bound must be 0..8");
	}

	let foreignRuns = 0;
	let foreign: unknown;
	try {
		await withGovernanceLockRestart(async () => {
			foreignRuns += 1;
			throw new Error("sql down");
		});
	} catch (error) {
		foreign = error;
	}
	expect(foreignRuns).toBe(1);
	expect(foreign).toBeInstanceOf(Error);
	if (!(foreign instanceof Error)) throw new Error("foreign error was dropped");
	expect(foreign).not.toBeInstanceOf(GovernanceLockRestart);
	expect(foreign.message).toBe("sql down");
});

test("a complete projection keeps typed owners, identity, and the source revision", () => {
	const projection = projected(
		governanceProjectionFromRows({
			now: NOW,
			resourceType: "project",
			memberRoles: MEMBER_ROLES,
			ownershipRole: "project_owner",
			memberships: [
				{
					resourceId: "p1",
					subjectType: "user",
					subjectId: "bob",
					role: "editor",
					expiresAt: null,
				},
				{
					resourceId: "p1",
					subjectType: "user",
					subjectId: "carol",
					role: "viewer",
					expiresAt: NOW,
				},
				{
					resourceId: "p1",
					subjectType: "user",
					subjectId: "dave",
					role: "viewer",
					expiresAt: NOW + 1,
				},
			],
			identity: [
				{
					subjectType: "user",
					subjectId: "alice",
					role: "project_owner",
					scopeType: "project",
					scopeId: "p1",
					appliesTo: "self",
				},
				{
					subjectType: "group",
					subjectId: "g1",
					role: "project_viewer",
					scopeType: "org",
					scopeId: "o1",
					appliesTo: "descendants",
				},
			],
			owners: [{ resourceId: "p1", subjectType: "user", subjectId: "owen" }],
			sources: [
				{
					resourceType: "document",
					memberRoles: { reader: "document_reader" },
					ownershipRole: "document_owner",
					memberships: [
						{
							resourceId: "d1",
							subjectType: "user",
							subjectId: "bob",
							role: "reader",
							expiresAt: null,
						},
					],
					owners: [{ resourceId: "d1", subjectType: "user", subjectId: "nina" }],
				},
			],
			lockedResource: {
				hierarchyRevision: "rev-9",
				parents: [{ type: "org", id: "o1" }],
				attributes: { region: "eu" },
			},
		}),
	);
	expect(projection.resourceType).toBe("project");
	expect(projection.memberships).toEqual([
		{
			scope: { type: "project", id: "p1" },
			subject: { type: "user", id: "bob" },
			policyRole: "project_editor",
			expiresAt: null,
		},
		{
			scope: { type: "project", id: "p1" },
			subject: { type: "user", id: "dave" },
			policyRole: "project_viewer",
			expiresAt: NOW + 1,
		},
		{
			scope: { type: "document", id: "d1" },
			subject: { type: "user", id: "bob" },
			policyRole: "document_reader",
			expiresAt: null,
		},
	]);
	expect(projection.owners).toEqual([
		{
			scope: { type: "project", id: "p1" },
			subject: { type: "user", id: "owen" },
			ownershipRole: "project_owner",
		},
		{
			scope: { type: "document", id: "d1" },
			subject: { type: "user", id: "nina" },
			ownershipRole: "document_owner",
		},
	]);
	const typed = projection.owners[0];
	if (typed === undefined) throw new Error("typed owner missing");
	expect(Object.hasOwn(typed, "ownershipRole")).toBe(true);
	expect(projection.identityAssignments).toEqual([
		{
			subject: { type: "user", id: "alice" },
			role: "project_owner",
			scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" },
		},
		{
			subject: { type: "group", id: "g1" },
			role: "project_viewer",
			scope: { resource: { type: "org", id: "o1" }, appliesTo: "descendants" },
		},
	]);
	expect(projection.lockedResource).toEqual({
		hierarchyRevision: "rev-9",
		parents: [{ type: "org", id: "o1" }],
		attributes: { region: "eu" },
	});

	const plain = projected(
		projectRows({ owners: [{ resourceId: "p1", subjectType: "user", subjectId: "owen" }] }),
	);
	const omitted = plain.owners[0];
	if (omitted === undefined) throw new Error("plain owner missing");
	expect(Object.hasOwn(omitted, "ownershipRole")).toBe(false);
	expect(plain.owners).toEqual([
		{ scope: { type: "project", id: "p1" }, subject: { type: "user", id: "owen" } },
	]);
});

test("an incomplete source, identity, expiry, or revision is unavailable", () => {
	expect(projectRows({ now: Number.NaN })).toBe("unavailable");
	expect(
		projectRows({
			memberships: [
				{
					resourceId: "p1",
					subjectType: "user",
					subjectId: "bob",
					role: "editor",
					expiresAt: 1.5,
				},
			],
		}),
	).toBe("unavailable");
	expect(
		projectRows({
			identity: [
				{
					subjectType: "user",
					subjectId: "alice",
					role: "project_owner",
					scopeType: "project",
					scopeId: "p1",
					appliesTo: "self-and-descendants",
				},
			],
		}),
	).toBe("unavailable");
	expect(
		projectRows({
			identity: [
				{
					subjectType: "user",
					subjectId: "alice",
					role: "",
					scopeType: "project",
					scopeId: "p1",
					appliesTo: "self",
				},
			],
		}),
	).toBe("unavailable");
	expect(
		projectRows({
			lockedResource: { hierarchyRevision: "", parents: [], attributes: {} },
		}),
	).toBe("unavailable");
	expect(
		projectRows({
			lockedResource: {
				hierarchyRevision: "rev-9",
				parents: [{ type: "org", id: "" }],
				attributes: {},
			},
		}),
	).toBe("unavailable");
	expect(
		projectRows({
			sources: [
				{
					resourceType: "project",
					memberRoles: MEMBER_ROLES,
					ownershipRole: "project_owner",
					memberships: [],
					owners: [],
				},
			],
		}),
	).toBe("unavailable");
	expect(
		projectRows({
			sources: [
				{
					resourceType: "",
					memberRoles: { reader: "document_reader" },
					ownershipRole: "document_owner",
					memberships: [],
					owners: [],
				},
			],
		}),
	).toBe("unavailable");
	expect(
		projectRows({
			sources: [
				{
					resourceType: "document",
					memberRoles: { reader: "document_reader" },
					ownershipRole: "",
					memberships: [],
					owners: [],
				},
			],
		}),
	).toBe("unavailable");
});

test("lineage principals drop duplicates and refuse an incomplete or overflowing closure", () => {
	expect(governancePrincipalsFromLineage(ALICE, closedLineage())).toBe("unavailable");
	expect(governancePrincipalsFromLineage({ type: "user", id: "" }, openLineage([]))).toBe(
		"unavailable",
	);
	expect(
		governancePrincipalsFromLineage(
			ALICE,
			openLineage([
				{ type: "user", id: "alice" },
				{ type: "group", id: "g1" },
				{ type: "group", id: "g1" },
				{ type: "group", id: "g2" },
			]),
		),
	).toEqual([
		{ type: "user", id: "alice" },
		{ type: "group", id: "g1" },
		{ type: "group", id: "g2" },
	]);

	const overflowing: { type: string; id: string }[] = [];
	for (let index = 0; index < 65; index += 1) overflowing.push({ type: "group", id: `g${index}` });
	expect(governancePrincipalsFromLineage(ALICE, openLineage(overflowing))).toBe("unavailable");
	overflowing.pop();
	const bounded = governancePrincipalsFromLineage(ALICE, openLineage(overflowing));
	if (bounded === "unavailable") throw new Error("lineage within the bound was refused");
	expect(bounded.length).toBe(65);
	expect(bounded[0]).toEqual({ type: "user", id: "alice" });
	expect(bounded[64]).toEqual({ type: "group", id: "g63" });
});

test("a permanent membership and a live ownership revision are validated priors", () => {
	const member = grant("proof-prior-member");
	expect(
		governanceLivePrior(
			member.payload,
			[{ subject: { ...BOB }, role: "editor", expiresAt: null }],
			{ ...OWEN },
			SHARING_REVISION,
			NOW,
		),
	).toEqual({
		kind: "membership",
		membershipId: governanceMembershipWitnessId(BOB),
		role: "editor",
		expiresAt: null,
	});
	expect(
		governanceLivePrior(
			member.payload,
			[{ subject: { ...BOB }, role: "editor", expiresAt: null }],
			{ ...OWEN },
			SHARING_REVISION,
			-1,
		),
	).toBe("unavailable");
	expect(
		governanceLivePrior(
			member.payload,
			[{ subject: { ...BOB }, role: "editor", expiresAt: -1 }],
			{ ...OWEN },
			SHARING_REVISION,
			NOW,
		),
	).toBe("unavailable");

	const moved = transfer("proof-prior-owner", { mode: "none" });
	expect(governanceLivePrior(moved.payload, [], { ...CAROL }, SHARING_REVISION, NOW)).toEqual({
		kind: "ownership",
		owner: { ...CAROL },
		ownershipRevision: SHARING_REVISION,
	});
});

test("an expired row is the prior state of a revoke only; a grant and a change see it as gone", () => {
	const ended = NOW - 5_000;
	const expired = [{ subject: { ...BOB }, role: "viewer", expiresAt: ended }];
	const prior = (request: GovernanceFoundationRequest, rows = expired, now = NOW) =>
		governanceLivePrior(request.payload, rows, { ...OWEN }, SHARING_REVISION, now);
	// A revoke deletes the stored row, so it witnesses the expired row exactly as stored.
	expect(prior(revoke("proof-prior-revoke-expired"))).toEqual({
		kind: "membership",
		membershipId: governanceMembershipWitnessId(BOB),
		role: "viewer",
		expiresAt: ended,
	});
	// Equality with `now` is already expired, for every command.
	const atNow = [{ subject: { ...BOB }, role: "viewer", expiresAt: NOW }];
	expect(prior(revoke("proof-prior-revoke-now"), atNow)).toMatchObject({ expiresAt: NOW });
	// An expired row grants nothing: a grant replaces it and a change names a live membership.
	for (const request of [
		grant("proof-prior-grant-expired"),
		change("proof-prior-change", "viewer"),
	]) {
		expect(prior(request)).toEqual({ kind: "absent" });
		expect(prior(request, atNow)).toEqual({ kind: "absent" });
	}
	// A live row is unchanged for every command, and a malformed expiry stays unreadable.
	const live = [{ subject: { ...BOB }, role: "viewer", expiresAt: NOW + 1 }];
	for (const request of [
		revoke("proof-prior-revoke-live"),
		change("proof-prior-change-live", "viewer"),
	])
		expect(prior(request, live)).toMatchObject({ kind: "membership", expiresAt: NOW + 1 });
	const malformed = [{ subject: { ...BOB }, role: "viewer", expiresAt: -1 }];
	expect(prior(revoke("proof-prior-revoke-bad"), malformed)).toBe("unavailable");
	// No row at all is a readable absence, so a revoke of a member that is gone is a mismatch.
	expect(prior(revoke("proof-prior-revoke-none"), [])).toEqual({ kind: "absent" });
});

test("the owner of a complete projection is allowed by the explicit member check", () => {
	const projection = projected(
		governanceProjectionFromRows({
			now: NOW,
			resourceType: "project",
			memberRoles: MEMBER_ROLES,
			ownershipRole: "project_owner",
			memberships: [
				{
					resourceId: "p1",
					subjectType: "user",
					subjectId: "owen",
					role: "editor",
					expiresAt: null,
				},
			],
			identity: [],
			owners: [{ resourceId: "p1", subjectType: "user", subjectId: "owen" }],
			lockedResource: {
				hierarchyRevision: "rev-9",
				parents: [],
				attributes: {},
			},
		}),
	);
	const view = facts({
		projection,
		owner: { ...OWEN },
		memberships: [
			{ subject: { ...OWEN }, role: "editor", expiresAt: null },
			{ subject: { ...OWEN }, role: "editor", expiresAt: NOW },
		],
		lockedResource: {
			hierarchyRevision: "rev-9",
			parents: [],
			attributes: {},
		},
	});
	expect(
		evaluateGovernancePartyGuards({
			facts: view,
			party: { ...OWEN },
			partyRole: "approver",
			command: change("proof-owner-change", "viewer").payload,
			trusted: trust(),
			principals: [{ ...OWEN }],
		}),
	).toEqual({
		"management.members": "ALLOWED",
		"ceiling.next_role": "ALLOWED",
		"ceiling.current_role": "ALLOWED",
	});
});

test("identity roles off the chain count toward the binding bound as on the direct check", () => {
	const offChain = (count: number): RoleAssignment<"project_viewer">[] =>
		Array.from({ length: count }, (_, index) => ({
			subject: { type: "user", id: "owen" },
			role: "project_viewer",
			scope: { resource: { type: "project", id: `x${index}` }, appliesTo: "self" as const },
		}));
	const owned = {
		scope: { type: "project", id: "p1" },
		subject: { ...OWEN },
		ownershipRole: "project_owner",
	};
	// Owen's binding is his owner row plus `count` identity roles on other projects.
	const guards = (count: number) =>
		evaluateGovernancePartyGuards({
			facts: facts({
				projection: {
					memberships: [],
					identityAssignments: offChain(count),
					owners: [owned],
					resourceType: "project",
				},
				owner: { ...OWEN },
				memberships: [],
				lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
			}),
			party: { ...OWEN },
			partyRole: "approver",
			command: grant("proof-bound").payload,
			trusted: trust(),
			principals: [{ ...OWEN }],
		});
	// The direct check binds the same entries: Core takes 256 and refuses 257.
	const direct = (count: number) =>
		createAuthorizer(POLICY)
			.bind({
				subject: { ...OWEN },
				assignments: [
					...offChain(count),
					{
						subject: { ...OWEN },
						role: "project_owner" as const,
						scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" as const },
					},
				],
			})
			.check({ permission: "project:manage_members", resource: trust() });
	const allowed = { "management.members": "ALLOWED", "ceiling.next_role": "ALLOWED" };
	for (const total of [255, 256]) {
		expect({ total, guards: guards(total - 1) }).toEqual({ total, guards: allowed });
		expect({ total, allowed: direct(total - 1).allowed }).toEqual({ total, allowed: true });
	}
	expect(guards(256)).toEqual({
		"management.members": "NOT_GRANTED",
		"ceiling.next_role": "NOT_GRANTED",
	});
	expect(direct(256)).toMatchObject({ allowed: false, code: "INVALID_ASSIGNMENT" });
});

test("roles a team holds leave a passing party unconfirmed when they could exceed the bound", () => {
	const elsewhere = (
		subject: GovernanceFoundationRef,
		count: number,
	): RoleAssignment<"project_viewer">[] =>
		Array.from({ length: count }, (_, index) => ({
			subject: { type: subject.type, id: subject.id },
			role: "project_viewer",
			scope: {
				resource: { type: "project", id: `${subject.type}-${index}` },
				appliesTo: "self" as const,
			},
		}));
	const team = { type: "team", id: "eng" };
	// Owen owns p1 and holds `own` roles elsewhere; a team holds ten more. Subject-only evidence
	// cannot see whether Owen is in that team.
	const guards = (party: GovernanceFoundationRef, own: number, subjectOnly: boolean) =>
		evaluateGovernancePartyGuards({
			facts: {
				...facts({
					projection: {
						memberships: [],
						identityAssignments: [...elsewhere(OWEN, own), ...elsewhere(team, 10)],
						owners: [
							{
								scope: { type: "project", id: "p1" },
								subject: { ...OWEN },
								ownershipRole: "project_owner",
							},
						],
						resourceType: "project",
					},
					owner: { ...OWEN },
					memberships: [],
					lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
				}),
				...(subjectOnly ? { subjectOnlyGroupTypes: new Set(["team"]) } : {}),
			},
			party: { ...party },
			partyRole: "approver",
			command: grant("proof-team-bound").payload,
			trusted: trust(),
			principals: [{ ...party }],
		});
	const allowed = { "management.members": "ALLOWED", "ceiling.next_role": "ALLOWED" };
	// 1 owner row + 245 own + 10 possible = 256: within the bound even if all are his.
	expect(guards(OWEN, 245, true)).toEqual(allowed);
	// One more and the team's roles could carry him over: his pass cannot be confirmed.
	expect(guards(OWEN, 246, true)).toBe("unavailable");
	// With the groups resolved, rows outside his closure are not his.
	expect(guards(OWEN, 246, false)).toEqual(allowed);
	// Carol holds nothing on p1. No count lifts that refusal, so she still reads as an outsider.
	expect(guards(CAROL, 0, true)).toMatchObject({ "management.members": "NOT_GRANTED" });
	const crowded = evaluateGovernancePartyGuards({
		facts: {
			...facts({
				projection: {
					memberships: [],
					identityAssignments: elsewhere(team, 300),
					owners: [],
					resourceType: "project",
				},
				owner: { ...OWEN },
				memberships: [],
				lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
			}),
			subjectOnlyGroupTypes: new Set(["team"]),
		},
		party: { ...CAROL },
		partyRole: "approver",
		command: grant("proof-team-bound-outsider").payload,
		trusted: trust(),
		principals: [{ ...CAROL }],
	});
	expect(crowded).toMatchObject({ "management.members": "NOT_GRANTED" });
});

test("a recorded party whose count is unconfirmed holds the seal without revealing the request", async () => {
	const team = { type: "team", id: "eng" };
	const held = (count: number): RoleAssignment<"project_viewer">[] =>
		Array.from({ length: count }, (_, index) => ({
			subject: { ...team },
			role: "project_viewer",
			scope: { resource: { type: "project", id: `team-${index}` }, appliesTo: "self" as const },
		}));
	// Owen owns p1. The team's roles elsewhere may be his, and 256 of them would exceed the bound.
	const view = (count: number): GovernanceSealFacts => ({
		...facts({
			projection: {
				memberships: [],
				identityAssignments: held(count),
				owners: [
					{
						scope: { type: "project", id: "p1" },
						subject: { ...OWEN },
						ownershipRole: "project_owner",
					},
				],
				resourceType: "project",
			},
			owner: { ...OWEN },
			memberships: [],
			lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
		}),
		now: 5_000,
		subjectOnlyGroupTypes: new Set(["team"]),
	});
	const request = approve(approve(grant("proof-count-unconfirmed"), OWEN), CAROL);
	const within = await governanceSealEvidence(request, view(255));
	if (within === "unavailable") throw new Error("evidence was unavailable");
	expect(governanceFoundationDecisionAdmission(request, within, OWEN)).toBe("qualified");
	expect(governanceEvidenceUnconfirmed(within, OWEN)).toBe(false);
	// One more team role: the evidence stays readable, and only Owen is left unconfirmed.
	const over = await governanceSealEvidence(request, view(256));
	if (over === "unavailable") throw new Error("evidence was unavailable");
	expect(governanceFoundationDecisionAdmission(request, over, OWEN)).toBe("unavailable");
	expect(governanceEvidenceUnconfirmed(over, OWEN)).toBe(true);
	expect(evaluateGovernanceFoundationSeal(request, over).kind).not.toBe("seal");
	// Carol holds nothing on p1 and is refused by her own rows, as before.
	expect(governanceFoundationDecisionAdmission(request, over, CAROL)).toBe("unqualified");
	expect(governanceEvidenceUnconfirmed(over, CAROL)).toBe(false);
});

test("incomplete subject-only evidence confirms no party except an explicitly denied one", async () => {
	const projection: GovernanceProjection = {
		memberships: [],
		identityAssignments: [],
		owners: [
			{
				scope: { type: "project", id: "p1" },
				subject: { ...OWEN },
				ownershipRole: "project_owner",
			},
		],
		resourceType: "project",
	};
	const view = (subjectOnlyIncomplete: boolean) => ({
		...facts({
			projection,
			owner: { ...OWEN },
			memberships: [],
			lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
		}),
		...(subjectOnlyIncomplete ? { subjectOnlyIncomplete } : {}),
	});
	// Owen owns p1, so every approver guard passes; Carol holds nothing there.
	const request = approve(approve(grant("proof-unconfirmed"), OWEN), CAROL);
	const evidence = await governanceSealEvidence(request, view(true));
	if (evidence === "unavailable") throw new Error("evidence was unavailable");
	type Party = { readonly approver: GovernanceFoundationRef; readonly eligibility: string };
	const partyIn = (from: { readonly parties: readonly unknown[] }, ref: GovernanceFoundationRef) =>
		(from.parties as readonly Party[]).find((entry) => entry.approver.id === ref.id);
	const party = (ref: GovernanceFoundationRef) => partyIn(evidence, ref);
	expect(party(OWEN)?.eligibility).toBe("unavailable");
	expect(governanceEvidenceUnconfirmed(evidence, OWEN)).toBe(true);
	// Carol fails a guard only for lack of authority, which a team allow could supply: a
	// rejection she recorded could still be a veto, so her standing is unconfirmed too.
	expect(party(CAROL)?.eligibility).toBe("unavailable");
	expect(governanceEvidenceUnconfirmed(evidence, CAROL)).toBe(true);
	// An explicit deny from the party's own rows is decisive: no team can lift it.
	const denied = approve(grant("proof-unconfirmed-denied"), BOB);
	const deniedEvidence = await governanceSealEvidence(denied, {
		...view(true),
		projection: {
			...projection,
			memberships: [
				{
					scope: { type: "project", id: "p1" },
					subject: { ...BOB },
					policyRole: "project_viewer",
					expiresAt: null,
				},
			],
		},
		memberships: [{ subject: { ...BOB }, role: "viewer", expiresAt: null }],
	});
	if (deniedEvidence === "unavailable") throw new Error("evidence was unavailable");
	expect(partyIn(deniedEvidence, BOB)?.eligibility).toBe("eligible");
	expect(governanceEvidenceUnconfirmed(deniedEvidence, BOB)).toBe(false);
	// Complete evidence confirms the owner as before.
	const complete = await governanceSealEvidence(request, view(false));
	if (complete === "unavailable") throw new Error("evidence was unavailable");
	expect(partyIn(complete, OWEN)?.eligibility).toBe("eligible");
	expect(governanceEvidenceUnconfirmed(complete, OWEN)).toBe(false);
	// The owner as transfer consenter cannot be confirmed either, and none of its guards reads as
	// a refusal (the foundation reads refusals first, which would refuse the consent terminally).
	const consent = await governanceOwnerGuards(view(true), TENANT, { ...OWEN });
	if (consent === "unavailable") throw new Error("consent evidence was unavailable");
	expect(consent.eligibility).toBe("unavailable");
	expect(Object.values(consent.guards).every((code) => code === "AUTHORITY_UNAVAILABLE")).toBe(
		true,
	);

	// Seal level: Owen approves and Carol, who holds nothing here, rejects. With complete
	// evidence her rejection does not count and Owen's approval seals. With incomplete evidence a
	// team could make her rejection a veto, so the seal cannot be decided.
	const rejected = recordGovernanceFoundationDecision(approve(grant("proof-veto"), OWEN), {
		expectedRevision: 1,
		approver: { ...CAROL },
		decision: "reject",
		payloadDigest: approve(grant("proof-veto"), OWEN).payloadDigest,
		policyRolePair: { ...PAIR },
		principalClosure: [{ ...CAROL }],
		now: readGovernanceFoundationClock(() => 600),
	});
	if (!rejected.ok) throw new Error(`fixture decision refused: ${rejected.reason}`);
	const sealWith = async (incomplete: boolean) => {
		// Inside the fixture request's deadline.
		const sealed = await governanceSealEvidence(rejected.request, {
			...view(incomplete),
			now: 5_000,
		});
		if (sealed === "unavailable") throw new Error("evidence was unavailable");
		return evaluateGovernanceFoundationSeal(rejected.request, sealed);
	};
	expect((await sealWith(false)).kind).toBe("seal");
	expect((await sealWith(true)).kind).toBe("unavailable");
	// Isolated: Carol's rejection alone. Read as unqualified (the old reading) it is skipped and the
	// request stays pending; under incomplete evidence it is a possible veto, so it is unavailable.
	const onlyRejected = recordGovernanceFoundationDecision(grant("proof-veto-alone"), {
		expectedRevision: 0,
		approver: { ...CAROL },
		decision: "reject",
		payloadDigest: grant("proof-veto-alone").payloadDigest,
		policyRolePair: { ...PAIR },
		principalClosure: [{ ...CAROL }],
		now: readGovernanceFoundationClock(() => 600),
	});
	if (!onlyRejected.ok) throw new Error(`fixture decision refused: ${onlyRejected.reason}`);
	const alone = async (incomplete: boolean) => {
		const sealed = await governanceSealEvidence(onlyRejected.request, {
			...view(incomplete),
			now: 5_000,
		});
		if (sealed === "unavailable") throw new Error("evidence was unavailable");
		return evaluateGovernanceFoundationSeal(onlyRejected.request, sealed).kind;
	};
	expect(await alone(false)).toBe("pending");
	expect(await alone(true)).toBe("unavailable");
});

test("a group target without a bound graph answers an outsider as unqualified, not unavailable", async () => {
	const TEAM: GovernanceFoundationRef = { type: "team", id: "crew" };
	const grantToTeam = (requestId: string) =>
		open(requestId, {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "grantRole",
			tenantId: TENANT,
			resource: resource(),
			target: { ...TEAM },
			role: "editor",
			expiresAt: null,
			prior: { kind: "absent" },
		});
	const projection: GovernanceProjection = {
		memberships: [],
		identityAssignments: [],
		owners: [
			{
				scope: { type: "project", id: "p1" },
				subject: { ...OWEN },
				ownershipRole: "project_owner",
			},
		],
		resourceType: "project",
	};
	const view = (
		groupGraphBound: boolean,
		targetEligibility: GovernanceSealFacts["targetEligibility"] = "eligible",
	): GovernanceSealFacts => ({
		...facts({
			projection,
			owner: { ...OWEN },
			memberships: [],
			lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
		}),
		now: 5_000,
		targetKind: "group",
		targetEligibility,
		groupGraphBound,
	});
	// Owen owns p1, so every approver guard passes; Carol holds nothing there.
	const request = approve(approve(grantToTeam("proof-group-target"), OWEN), CAROL);
	const evidence = await governanceSealEvidence(request, view(false));
	// The evidence is readable: whether a caller would count is still decided per party.
	if (evidence === "unavailable") throw new Error("evidence was unavailable");
	type Party = { readonly approver: GovernanceFoundationRef; readonly closure: unknown };
	const party = (ref: GovernanceFoundationRef) =>
		(evidence.parties as readonly Party[]).find((entry) => entry.approver.id === ref.id);
	// Owen would count, but a subject-only closure cannot show he is outside the team.
	expect(party(OWEN)?.closure).toBe("unavailable");
	expect(governanceFoundationDecisionAdmission(request, evidence, OWEN)).toBe("unavailable");
	// Carol is refused by her own rows whatever her teams: an outsider, not an unavailable party.
	expect(party(CAROL)?.closure).toEqual([{ ...CAROL }]);
	expect(governanceFoundationDecisionAdmission(request, evidence, CAROL)).toBe("unqualified");
	// Neither is a subject-only "unconfirmed" party: that marker is for unseen team rows.
	expect(governanceEvidenceUnconfirmed(evidence, OWEN)).toBe(false);
	expect(governanceEvidenceUnconfirmed(evidence, CAROL)).toBe(false);
	// The request still cannot seal, and a target that left the tenant is still refused.
	expect(evaluateGovernanceFoundationSeal(request, evidence)).toMatchObject({
		kind: "unavailable",
	});
	const departed = await governanceSealEvidence(request, view(false, "ineligible"));
	if (departed === "unavailable") throw new Error("evidence was unavailable");
	expect(evaluateGovernanceFoundationSeal(request, departed)).toMatchObject({
		kind: "refuse",
		code: "INELIGIBLE_TARGET",
	});
	// With a bound graph the closure is complete and Owen's approval seals as before.
	const bound = await governanceSealEvidence(request, view(true));
	if (bound === "unavailable") throw new Error("evidence was unavailable");
	expect(governanceFoundationDecisionAdmission(request, bound, OWEN)).toBe("qualified");
	expect(evaluateGovernanceFoundationSeal(request, bound).kind).toBe("seal");
});

test("a viewer deny is an explicit refusal and the next role is not granted", () => {
	const projection = projected(
		projectRows({
			memberships: [
				{
					resourceId: "p1",
					subjectType: "user",
					subjectId: "bob",
					role: "viewer",
					expiresAt: null,
				},
			],
		}),
	);
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({
				projection,
				memberships: [{ subject: { ...BOB }, role: "viewer", expiresAt: null }],
			}),
			party: { ...BOB },
			partyRole: "approver",
			command: grant("proof-viewer-grant").payload,
			trusted: trust(),
			principals: [{ ...BOB }],
		}),
	).toEqual({
		"management.members": "EXPLICIT_DENY",
		"ceiling.next_role": "NOT_GRANTED",
	});
});

test("an incomplete live row, identity scope, or unmapped role is unavailable", () => {
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({
				projection: emptyProjection(),
				memberships: [{ subject: { ...BOB }, role: "editor", expiresAt: null }],
			}),
			party: { ...BOB },
			partyRole: "approver",
			command: grant("proof-incomplete-live").payload,
			trusted: trust(),
			principals: [{ ...BOB }],
		}),
	).toBe("unavailable");
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({
				projection: emptyProjection(),
				memberships: [{ subject: { ...BOB }, role: "editor", expiresAt: 1.5 }],
			}),
			party: { ...BOB },
			partyRole: "approver",
			command: grant("proof-bad-expiry").payload,
			trusted: trust(),
			principals: [{ ...BOB }],
		}),
	).toBe("unavailable");
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({
				projection: {
					memberships: [
						{
							scope: { type: "project", id: "p1" },
							subject: { ...BOB },
							policyRole: "",
							expiresAt: null,
						},
					],
					identityAssignments: [],
					owners: [],
					resourceType: "project",
				},
				memberships: [],
			}),
			party: { ...BOB },
			partyRole: "approver",
			command: grant("proof-empty-role").payload,
			trusted: trust(),
			principals: [{ ...BOB }],
		}),
	).toBe("unavailable");
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({
				projection: {
					memberships: [],
					identityAssignments: [
						{
							subject: { ...BOB },
							role: "project_viewer",
							scope: { resource: { type: "project", id: "p1" }, appliesTo: "tree" },
						} as unknown as RoleAssignment,
					],
					owners: [],
					resourceType: "project",
				},
				memberships: [],
			}),
			party: { ...BOB },
			partyRole: "approver",
			command: grant("proof-bad-identity").payload,
			trusted: trust(),
			principals: [{ ...BOB }],
		}),
	).toBe("unavailable");
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({
				projection: emptyProjection(),
				memberships: [],
				lockedResource: { hierarchyRevision: "", parents: [], attributes: {} },
			}),
			party: { ...OWEN },
			partyRole: "approver",
			command: grant("proof-blank-revision").payload,
			trusted: trust(),
			principals: [{ ...OWEN }],
		}),
	).toBe("unavailable");
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({
				projection: emptyProjection(),
				memberships: [],
				lockedResource: {
					hierarchyRevision: "rev-9",
					parents: [{ type: "", id: "parent" }],
					attributes: {},
				},
			}),
			party: { ...OWEN },
			partyRole: "approver",
			command: grant("proof-blank-parent").payload,
			trusted: trust(),
			principals: [{ ...OWEN }],
		}),
	).toBe("unavailable");
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({ projection: emptyProjection(), memberships: [] }),
			party: { ...OWEN },
			partyRole: "approver",
			command: change("proof-unmapped-prior", "auditor").payload,
			trusted: trust(),
			principals: [{ ...OWEN }],
		}),
	).toBe("unavailable");
	expect(
		evaluateGovernancePartyGuards({
			facts: facts({ projection: emptyProjection(), memberships: [] }),
			party: { ...OWEN },
			partyRole: "approver",
			command: transfer("proof-unmapped-former", { mode: "role", role: "auditor" }).payload,
			trusted: trust(),
			principals: [{ ...OWEN }],
		}),
	).toBe("unavailable");
});

test("owner consent guards allow the owner and refuse a non-owner", async () => {
	const locked = {
		hierarchyRevision: "rev-9",
		parents: [] as { type: string; id: string }[],
		attributes: {},
	};
	const ownerView = facts({
		projection: projected(
			projectRows({
				ownershipRole: "project_owner",
				owners: [{ resourceId: "p1", subjectType: "user", subjectId: "owen" }],
			}),
		),
		memberships: [],
		owner: { ...OWEN },
		lockedResource: locked,
	});
	expect(await governanceOwnerGuards(ownerView, TENANT, { ...OWEN })).toEqual({
		eligibility: "eligible",
		guards: {
			"management.ownership": "ALLOWED",
			"ownership.post_state": "ALLOWED",
		},
	});
	expect(
		await governanceOwnerGuards(
			facts({
				projection: emptyProjection(),
				memberships: [],
				owner: { ...OWEN },
				lockedResource: locked,
			}),
			TENANT,
			{ ...CAROL },
		),
	).toEqual({
		eligibility: "eligible",
		guards: {
			"management.ownership": "NOT_GRANTED",
			"ownership.post_state": "NOT_GRANTED",
		},
	});
});

test("a flat proof admits and an unbound request stays unavailable", () => {
	const request = grant("proof-flat");
	expect(governanceDsActorResult(request, CAROL)).toBe("absent");
	expect(governanceAdmitInheritance(request, sealDecision(CAROL))).toBe("unavailable");
	governanceBindFlatSessionProof(request);
	expect(governanceAdmitInheritance(request, sealDecision(CAROL))).toBe("ok");
	expect(governanceDsActorResult(request, CAROL)).toBe("absent");
});

test("a transfer actor with an unavailable closure is not admitted", () => {
	const request = transfer("proof-transfer-closed", { mode: "none" });
	expect(
		governanceRecordInheritanceProof(
			request,
			proofInput(
				{
					memberships: [],
					identityAssignments: [],
					owners: [
						{
							scope: { type: "project", id: "p1" },
							subject: { ...OWEN },
							ownershipRole: "project_owner",
						},
					],
					resourceType: "project",
				},
				{ ...OWEN },
				new Map([[governanceActorKey(OWEN), "unavailable"]]),
			),
		),
	).toBe("ok");
	expect(governanceDsActorResult(request, OWEN)).toBe("unavailable");
	expect(governanceAdmitInheritance(request, sealDecision(CAROL))).toBe("unavailable");
});

test("a grant of a role the target already holds records a checked proof", () => {
	const request = approve(grant("proof-grant-held"), CAROL);
	expect(
		governanceRecordInheritanceProof(
			request,
			proofInput(
				{
					memberships: [
						{
							scope: { type: "project", id: "p1" },
							subject: { ...BOB },
							policyRole: "project_editor",
							expiresAt: null,
						},
					],
					identityAssignments: [assignment(CAROL, "project_editor")],
					owners: [{ scope: { type: "project", id: "p1" }, subject: { ...CAROL } }],
					resourceType: "project",
				},
				{ ...OWEN },
				new Map([[governanceActorKey(CAROL), [{ ...CAROL }]]]),
			),
		),
	).toBe("ok");
	const actor = governanceDsActorResult(request, CAROL);
	const admitted = governanceAdmitInheritance(request, sealDecision(CAROL));
	if (actor === "ok") expect(admitted).toBe("ok");
	else if (actor === "forbidden") expect(admitted).toBe("pending");
	else {
		expect(actor).toBe("unavailable");
		expect(admitted).toBe("unavailable");
	}
	expect(governanceAdmitInheritance(request, { kind: "reject" })).toBe("ok");
});

test("a former owner role is written onto the held membership", () => {
	const request = transfer("proof-former-held", { mode: "role", role: "viewer" });
	expect(
		governanceRecordInheritanceProof(
			request,
			proofInput(
				{
					memberships: [
						{
							scope: { type: "project", id: "p1" },
							subject: { ...OWEN },
							policyRole: "project_editor",
							expiresAt: null,
						},
					],
					identityAssignments: [],
					owners: [
						{
							scope: { type: "project", id: "p1" },
							subject: { ...OWEN },
							ownershipRole: "project_owner",
						},
					],
					resourceType: "project",
				},
				{ ...OWEN },
				new Map([[governanceActorKey(OWEN), "unavailable"]]),
			),
		),
	).toBe("ok");
	expect(governanceDsActorResult(request, OWEN)).toBe("unavailable");
	expect(governanceAdmitInheritance(request, sealDecision(CAROL))).toBe("unavailable");
	expect(
		governanceRecordInheritanceProof(
			transfer("proof-former-missing", { mode: "role", role: "auditor" }),
			proofInput(
				{
					memberships: [],
					identityAssignments: [],
					owners: [
						{
							scope: { type: "project", id: "p1" },
							subject: { ...OWEN },
							ownershipRole: "project_owner",
						},
					],
					resourceType: "project",
				},
				{ ...OWEN },
				new Map([[governanceActorKey(OWEN), [{ ...OWEN }]]]),
			),
		),
	).toBe("unavailable");
});

test("removing a deny waits on the owner closure", () => {
	const projection: GovernanceProjection = {
		memberships: [
			{
				scope: { type: "project", id: "p1" },
				subject: { ...BOB },
				policyRole: "project_viewer",
				expiresAt: null,
			},
		],
		identityAssignments: [],
		owners: [],
		resourceType: "project",
	};
	const record = (
		requestId: string,
		owner: GovernanceFoundationRef,
		closures: ReadonlyMap<string, readonly GovernanceFoundationRef[] | "unavailable">,
	) => {
		const request = approve(revoke(requestId), CAROL);
		expect(governanceRecordInheritanceProof(request, proofInput(projection, owner, closures))).toBe(
			"ok",
		);
		expect(governanceDsActorResult(request, CAROL)).toBe("ok");
		return request;
	};
	const carol = new Map<string, readonly GovernanceFoundationRef[] | "unavailable">([
		[governanceActorKey(CAROL), [{ ...CAROL }]],
	]);
	expect(
		governanceAdmitInheritance(
			record("proof-revoke-closed", { ...OWEN }, carol),
			sealDecision(CAROL),
		),
	).toBe("unavailable");
	expect(
		governanceAdmitInheritance(
			record(
				"proof-revoke-excluded",
				{ ...ALICE },
				new Map([
					[governanceActorKey(CAROL), [{ ...CAROL }]],
					[governanceActorKey(ALICE), [{ ...ALICE }]],
				]),
			),
			sealDecision(CAROL),
		),
	).toEqual({ kind: "forbidden", code: "EXPLICIT_DENY" });
	expect(
		governanceAdmitInheritance(
			record("proof-revoke-pending", { ...CAROL }, carol),
			sealDecision(CAROL),
		),
	).toBe("pending");
});
function splitResourcePolicy() {
	return definePolicy({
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
}

function documentCeilingPolicy() {
	return definePolicy({
		resources: {
			project: { actions: ["read"] },
			document: { parent: "project", actions: ["read", "manage_members"] },
		},
		roles: {
			document_owner: {
				scope: "document",
				rules: [
					{ effect: "allow", permission: "document:read" },
					{ effect: "allow", permission: "document:manage_members" },
				],
			},
			document_editor: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
			project_reader: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	});
}

function poisonProjection(): GovernanceProjection {
	return {
		memberships: [
			{
				scope: { type: "project", id: "p1" },
				subject: { ...ADA },
				policyRole: "project_reader",
				expiresAt: null,
			},
		],
		identityAssignments: [],
		owners: [
			{
				scope: { type: "project", id: "p1" },
				subject: { ...ADA },
				ownershipRole: "project_owner",
			},
			{
				scope: { type: "document", id: "p1" },
				subject: { ...ADA },
				ownershipRole: "document_owner",
			},
		],
		resourceType: "project",
	};
}

function transferFrom(requestId: string, owner: GovernanceFoundationRef) {
	return open(requestId, {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "transferOwnership",
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		formerOwner: { mode: "none" },
		prior: { kind: "ownership", owner: { ...owner }, ownershipRevision: "or-1" },
	});
}

function fencedAttributes(): Readonly<Record<string, unknown>> {
	return { region: { site: "eu", tags: ["a", "b"] } };
}

function fencedAuthority(attributes: Readonly<Record<string, unknown>>) {
	const created = createGovernanceFactAuthority({
		identity: "complete",
		resource: "complete",
		durableContext: ["tenant", "sharing"],
		resourceAttributes: attributes,
		tenantId: TENANT,
		sharingRevision: SHARING_REVISION,
	});
	if (created === "unavailable") throw new Error("fenced authority was unavailable");
	return created;
}

function expectPriorAdmission(
	request: GovernanceFoundationRequest,
	actor: GovernanceFoundationRef,
) {
	const result = governanceDsActorResult(request, actor);
	const admitted = governanceAdmitInheritance(request, sealDecision(CAROL));
	if (result === "ok") expect(admitted).toBe("ok");
	else {
		expect(result).toBe("forbidden");
		expect(admitted).toEqual({ kind: "forbidden", code: "NOT_GRANTED" });
	}
}

test("the receipt inherits lifetime boundaries of identity facts used by the proof", async () => {
	const request = approve(
		open("proof-identity-expiry", {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "grantRole",
			tenantId: TENANT,
			resource: resource(),
			target: { ...BOB },
			role: "viewer",
			expiresAt: null,
			prior: { kind: "absent" },
		}),
		ADA,
	);
	const source = facts({
		projection: emptyProjection(),
		owner: { ...ADA },
		memberships: [],
		lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
	});
	const key = JSON.stringify([ADA.type, ADA.id]);
	const identityExpiries = new Map([
		[key, [new Date(NOW + 1000).toISOString()]],
		[JSON.stringify(["user", "unrelated"]), [new Date(NOW).toISOString()]],
	]);
	const parent = { type: "project", id: "parent" };
	const projected = {
		...emptyProjection(),
		memberships: [
			{ scope: parent, subject: { ...ADA }, policyRole: "project_reader", expiresAt: NOW + 500 },
			{
				scope: { type: "project", id: "elsewhere" },
				subject: { ...ADA },
				policyRole: "project_reader",
				expiresAt: NOW,
			},
		],
	};
	const withParent = {
		...source,
		projection: projected,
		lockedResource: { hierarchyRevision: "rev-9", parents: [parent], attributes: {} },
	};
	const parentEvidence = await governanceSealEvidence(request, { ...withParent, identityExpiries });
	expect(parentEvidence).toMatchObject({ expiries: [NOW + 500, NOW + 1000] });
	const evidence = await governanceSealEvidence(request, { ...source, identityExpiries });
	expect(evidence).toMatchObject({ expiries: [NOW + 1000] });
	identityExpiries.set(key, [new Date(NOW).toISOString()]);
	expect(await governanceSealEvidence(request, { ...source, identityExpiries })).toBe(
		"unavailable",
	);
});

test("an explicit delegation deny remains on the approver guards", async () => {
	const request = approve(
		open("proof-explicit-deny", {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "grantRole",
			tenantId: TENANT,
			resource: resource(),
			target: { ...BOB },
			role: "owner",
			expiresAt: null,
			prior: { kind: "absent" },
		}),
		ADA,
	);
	const evidence = await governanceSealEvidence(
		request,
		facts({
			projection: poisonProjection(),
			owner: { ...ADA },
			memberships: [],
			lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes: {} },
			policyDocument: splitResourcePolicy(),
			memberRoles: { owner: "project_owner", reader: "project_reader" },
			management: { members: "project:read", ownership: "project:read" },
			inheritingTypes: new Set(["document"]),
		}),
	);
	if (evidence === "unavailable") throw new Error("explicit deny evidence was unavailable");
	expect(governanceDsActorResult(request, ADA)).toBe("forbidden");
	expect(evidence.parties).toEqual([
		{
			approver: { type: "user", id: "ada" },
			closure: [{ type: "user", id: "ada" }],
			eligibility: "eligible",
			guards: {
				"management.members": "EXPLICIT_DENY",
				"ceiling.next_role": "EXPLICIT_DENY",
			},
		},
	]);
});

test("fenced resource objects and arrays must match the locked projection", () => {
	const authority = fencedAuthority(fencedAttributes());
	const projection = projected(
		governanceProjectionFromRows({
			now: NOW,
			resourceType: "project",
			memberRoles: MEMBER_ROLES,
			ownershipRole: "project_owner",
			memberships: [
				{
					resourceId: "p1",
					subjectType: "user",
					subjectId: "owen",
					role: "editor",
					expiresAt: null,
				},
			],
			identity: [],
			owners: [{ resourceId: "p1", subjectType: "user", subjectId: "owen" }],
			lockedResource: {
				hierarchyRevision: "rev-9",
				parents: [],
				attributes: fencedAttributes(),
			},
		}),
	);
	const command = change("proof-fenced-object", "viewer").payload;
	const view = (attributes: Readonly<Record<string, unknown>>) =>
		facts({
			projection,
			owner: { ...OWEN },
			memberships: [
				{ subject: { ...OWEN }, role: "editor", expiresAt: null },
				{ subject: { ...OWEN }, role: "editor", expiresAt: NOW },
			],
			lockedResource: { hierarchyRevision: "rev-9", parents: [], attributes },
			factAuthority: authority,
		});
	expect(
		evaluateGovernancePartyGuards({
			facts: view(fencedAttributes()),
			party: { ...OWEN },
			partyRole: "approver",
			command,
			trusted: trust(),
			principals: [{ ...OWEN }],
		}),
	).toEqual({
		"management.members": "ALLOWED",
		"ceiling.next_role": "ALLOWED",
		"ceiling.current_role": "ALLOWED",
	});
	for (const attributes of [
		{ region: { site: "eu", tags: ["a"] } },
		{ region: { site: "eu", tags: ["a", "c"] } },
		{ region: { site: "eu", labels: ["a", "b"] } },
	]) {
		expect(
			evaluateGovernancePartyGuards({
				facts: view(attributes),
				party: { ...OWEN },
				partyRole: "approver",
				command,
				trusted: trust(),
				principals: [{ ...OWEN }],
			}),
		).toBe("unavailable");
	}
});

test("a non-owner revoke lifts the current role and keeps the ancestor assignment", () => {
	const policy = documentCeilingPolicy();
	const projection: GovernanceProjection = {
		memberships: [
			{
				scope: { type: "document", id: "d1" },
				subject: { ...CAROL },
				policyRole: "document_editor",
				expiresAt: null,
			},
		],
		identityAssignments: [
			{
				subject: { type: "user", id: "carol" },
				role: "project_reader",
				scope: { resource: { type: "project", id: "p1" }, appliesTo: "descendants" },
			} as RoleAssignment,
			{
				subject: { type: "user", id: "carol" },
				role: "project_reader",
				scope: { resource: { type: "org", id: "o9" }, appliesTo: "descendants" },
			} as RoleAssignment,
		],
		owners: [
			{
				scope: { type: "document", id: "d1" },
				subject: { ...OWEN },
				ownershipRole: "document_owner",
			},
		],
		resourceType: "document",
	};
	const view = facts({
		projection,
		owner: { ...OWEN },
		memberships: [{ subject: { ...CAROL }, role: "editor", expiresAt: null }],
		lockedResource: {
			hierarchyRevision: "rev-9",
			parents: [{ type: "project", id: "p1" }],
			attributes: {},
		},
		policyDocument: policy,
		memberRoles: { editor: "document_editor" },
		ownershipRole: "document_owner",
		management: { members: "document:manage_members", ownership: "document:manage_members" },
		resource: { type: "document", id: "d1" },
	});
	const trusted = trustedResource(
		{ type: "document", id: "d1" },
		[{ type: "project", id: "p1" }],
		{},
	);
	const revoked = open("proof-revoke-ancestor", {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "revokeMember",
		tenantId: TENANT,
		resource: { type: "document", id: "d1", incarnation: VERSION },
		target: { ...CAROL },
		prior: { kind: "membership", membershipId: "m1", role: "editor", expiresAt: null },
	});
	const granted = open("proof-grant-ceiling", {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "grantRole",
		tenantId: TENANT,
		resource: { type: "document", id: "d1", incarnation: VERSION },
		target: { ...BOB },
		role: "editor",
		expiresAt: null,
		prior: { kind: "absent" },
	});
	expect(
		evaluateGovernancePartyGuards({
			facts: view,
			party: { ...CAROL },
			partyRole: "approver",
			command: revoked.payload,
			trusted,
			principals: [{ ...CAROL }],
		}),
	).toEqual({
		"management.members": "NOT_GRANTED",
		"ceiling.current_role": "ALLOWED",
	});
	expect(
		evaluateGovernancePartyGuards({
			facts: view,
			party: { ...CAROL },
			partyRole: "approver",
			command: granted.payload,
			trusted,
			principals: [{ ...CAROL }],
		}),
	).toEqual({
		"management.members": "NOT_GRANTED",
		"ceiling.next_role": "NOT_GRANTED",
	});
});

test("a membership on the parent counts toward approval only when the type inherits", () => {
	const policy = definePolicy({
		resources: {
			project: { actions: ["read"] },
			document: { parent: "project", actions: ["read", "manage_members"] },
		},
		roles: {
			project_manager: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "document:read" },
					{ effect: "allow", permission: "document:manage_members" },
				],
			},
			document_owner: {
				scope: "document",
				rules: [
					{ effect: "allow", permission: "document:read" },
					{ effect: "allow", permission: "document:manage_members" },
				],
			},
			document_editor: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
		},
	});
	// Carol manages the parent project and holds nothing on the document itself.
	const view = (inheritingTypes: ReadonlySet<string>) =>
		facts({
			projection: {
				memberships: [
					{
						scope: { type: "project", id: "p1" },
						subject: { ...CAROL },
						policyRole: "project_manager",
						expiresAt: null,
					},
				],
				identityAssignments: [],
				owners: [
					{
						scope: { type: "document", id: "d1" },
						subject: { ...OWEN },
						ownershipRole: "document_owner",
					},
				],
				resourceType: "document",
			},
			owner: { ...OWEN },
			memberships: [],
			lockedResource: {
				hierarchyRevision: "rev-9",
				parents: [{ type: "project", id: "p1" }],
				attributes: {},
			},
			policyDocument: policy,
			memberRoles: { editor: "document_editor" },
			ownershipRole: "document_owner",
			management: { members: "document:manage_members", ownership: "document:manage_members" },
			resource: { type: "document", id: "d1" },
			inheritingTypes,
		});
	const granted = open("proof-grant-parent-manager", {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "grantRole",
		tenantId: TENANT,
		resource: { type: "document", id: "d1", incarnation: VERSION },
		target: { ...BOB },
		role: "editor",
		expiresAt: null,
		prior: { kind: "absent" },
	});
	const guards = (inheritingTypes: ReadonlySet<string>) =>
		evaluateGovernancePartyGuards({
			facts: view(inheritingTypes),
			party: { ...CAROL },
			partyRole: "approver",
			command: granted.payload,
			trusted: trustedResource({ type: "document", id: "d1" }, [{ type: "project", id: "p1" }], {}),
			principals: [{ ...CAROL }],
		});
	// Flat: a direct check gives Carol nothing on the document, so she is not an approver either.
	expect(guards(new Set<string>())).toEqual({
		"management.members": "NOT_GRANTED",
		"ceiling.next_role": "NOT_GRANTED",
	});
	expect(guards(new Set(["project"]))).toEqual({
		"management.members": "NOT_GRANTED",
		"ceiling.next_role": "NOT_GRANTED",
	});
	expect(guards(new Set(["document"]))).toEqual({
		"management.members": "ALLOWED",
		"ceiling.next_role": "ALLOWED",
	});

	// The same holds for an ownership transfer: a parent manager is no transfer approver on a flat
	// document, so it cannot count toward the transfer quorum either.
	const moved = open("proof-transfer-parent-manager", {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "transferOwnership",
		tenantId: TENANT,
		resource: { type: "document", id: "d1", incarnation: VERSION },
		target: { ...BOB },
		formerOwner: { mode: "none" },
		prior: { kind: "ownership", owner: { ...OWEN }, ownershipRevision: "or-1" },
	});
	const transferGuards = (inheritingTypes: ReadonlySet<string>) =>
		evaluateGovernancePartyGuards({
			facts: view(inheritingTypes),
			party: { ...CAROL },
			partyRole: "approver",
			command: moved.payload,
			trusted: trustedResource({ type: "document", id: "d1" }, [{ type: "project", id: "p1" }], {}),
			principals: [{ ...CAROL }],
		});
	expect(transferGuards(new Set<string>())).toEqual({ "management.ownership": "NOT_GRANTED" });
	expect(transferGuards(new Set(["project"]))).toEqual({ "management.ownership": "NOT_GRANTED" });
	expect(transferGuards(new Set(["document"]))).toEqual({ "management.ownership": "ALLOWED" });
});

test("a deny-carrying role reaches a group only through its owner", () => {
	const TEAM: GovernanceFoundationRef = { type: "team", id: "ops" };
	const toTeam = (requestId: string, role: string, target: GovernanceFoundationRef = TEAM) =>
		open(requestId, {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "grantRole",
			tenantId: TENANT,
			resource: resource(),
			target: { ...target },
			role,
			expiresAt: null,
			prior: { kind: "absent" },
		});
	const closuresOf = (
		ownerClosure: readonly GovernanceFoundationRef[] | "unavailable",
		owner: GovernanceFoundationRef,
	) =>
		new Map<string, readonly GovernanceFoundationRef[] | "unavailable">([
			[governanceActorKey(CAROL), [{ ...CAROL }]],
			[governanceActorKey(owner), ownerClosure],
		]);
	const record = (
		request: GovernanceFoundationRequest,
		owner: GovernanceFoundationRef,
		ownerClosure: readonly GovernanceFoundationRef[] | "unavailable",
		targetKind: "user" | "group" = "group",
	) => {
		expect(
			governanceRecordInheritanceProof(request, {
				...proofInput(emptyProjection(), owner, closuresOf(ownerClosure, owner)),
				targetKind,
			}),
		).toBe("ok");
		return request;
	};
	const both: GovernanceFoundationSealDecision = {
		kind: "seal",
		threshold: 1,
		required: 1,
		counted: 2,
		countedApprovers: [{ ...CAROL }, { ...OWEN }],
	};

	// `viewer` carries a deny. A manager's approval alone waits for the owner.
	const managerOnly = record(approve(toTeam("proof-team-deny-manager", "viewer"), CAROL), OWEN, [
		{ ...OWEN },
	]);
	expect(governanceAdmitInheritance(managerOnly, sealDecision(CAROL))).toBe("pending");

	// The owner's counted approval carries it.
	const withOwner = record(
		approve(approve(toTeam("proof-team-deny-owner", "viewer"), CAROL), OWEN),
		OWEN,
		[{ ...OWEN }],
	);
	expect(governanceAdmitInheritance(withOwner, both)).toBe("ok");

	// So does the owner's own request (the fixture requester is Alice).
	const ownerAsked = record(approve(toTeam("proof-team-deny-asked", "viewer"), CAROL), ALICE, [
		{ ...ALICE },
	]);
	expect(governanceAdmitInheritance(ownerAsked, sealDecision(CAROL))).toBe("ok");

	// The owner cannot count for a group it belongs to, so there it must be the one asking.
	const ownerInside = record(
		approve(approve(toTeam("proof-team-deny-inside", "viewer"), CAROL), OWEN),
		OWEN,
		[{ ...OWEN }, { ...TEAM }],
	);
	expect(governanceAdmitInheritance(ownerInside, both)).toEqual({
		kind: "forbidden",
		code: "NOT_GRANTED",
	});
	const askedInside = record(approve(toTeam("proof-team-deny-asked-in", "viewer"), CAROL), ALICE, [
		{ ...ALICE },
		{ ...TEAM },
	]);
	expect(governanceAdmitInheritance(askedInside, sealDecision(CAROL))).toBe("ok");

	// An owner whose groups cannot be read is not presumed outside the group.
	const ownerUnread = record(
		approve(toTeam("proof-team-deny-unread", "viewer"), CAROL),
		OWEN,
		"unavailable",
	);
	expect(governanceAdmitInheritance(ownerUnread, sealDecision(CAROL))).toBe("unavailable");

	// A role without a deny, and a deny-carrying role for one person, stay a manager's to give.
	const allowOnly = record(approve(toTeam("proof-team-allow", "editor"), CAROL), OWEN, [
		{ ...OWEN },
	]);
	expect(governanceAdmitInheritance(allowOnly, sealDecision(CAROL))).toBe("ok");
	const person = record(
		approve(toTeam("proof-user-deny", "viewer", BOB), CAROL),
		OWEN,
		[{ ...OWEN }],
		"user",
	);
	expect(governanceAdmitInheritance(person, sealDecision(CAROL))).toBe("ok");
});

test("an owner bound by a deny lifts it by asking, and nobody else lifts it for them", () => {
	const TEAM: GovernanceFoundationRef = { type: "team", id: "ops" };
	const projection: GovernanceProjection = {
		memberships: [
			{
				scope: { type: "project", id: "p1" },
				subject: { ...TEAM },
				policyRole: "project_viewer",
				expiresAt: null,
			},
		],
		identityAssignments: [],
		owners: [],
		resourceType: "project",
	};
	const revokeTeam = (requestId: string) =>
		approve(
			open(requestId, {
				version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
				command: "revokeMember",
				tenantId: TENANT,
				resource: resource(),
				target: { ...TEAM },
				prior: { kind: "membership", membershipId: "m1", role: "viewer", expiresAt: null },
			}),
			CAROL,
		);
	const record = (requestId: string, owner: GovernanceFoundationRef) => {
		const request = revokeTeam(requestId);
		expect(
			governanceRecordInheritanceProof(request, {
				...proofInput(
					projection,
					owner,
					new Map<string, readonly GovernanceFoundationRef[] | "unavailable">([
						[governanceActorKey(CAROL), [{ ...CAROL }]],
						[governanceActorKey(owner), [{ ...owner }, { ...TEAM }]],
					]),
				),
				targetKind: "group",
			}),
		).toBe("ok");
		return request;
	};
	// The fixture requester is Alice. As the owner inside the denied team, her request is her part.
	expect(
		governanceAdmitInheritance(record("proof-recover-asked", ALICE), sealDecision(CAROL)),
	).toBe("ok");
	// Owen owns it and is inside the team, but Alice asked: Owen can never count.
	expect(
		governanceAdmitInheritance(record("proof-recover-other", OWEN), sealDecision(CAROL)),
	).toEqual({ kind: "forbidden", code: "EXPLICIT_DENY" });
});

test("bringing a deny-carrying membership's end forward waits for the owner", () => {
	const projection: GovernanceProjection = {
		memberships: [
			{
				scope: { type: "project", id: "p1" },
				subject: { ...BOB },
				policyRole: "project_viewer",
				expiresAt: null,
			},
		],
		identityAssignments: [],
		owners: [],
		resourceType: "project",
	};
	const sameRole = (requestId: string, expiresAt: number | null, priorExpiresAt: number | null) => {
		const request = approve(
			open(requestId, {
				version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
				command: "changeRole",
				tenantId: TENANT,
				resource: resource(),
				target: { ...BOB },
				role: "viewer",
				expiresAt,
				prior: {
					kind: "membership",
					membershipId: "m1",
					role: "viewer",
					expiresAt: priorExpiresAt,
				},
			}),
			CAROL,
		);
		expect(
			governanceRecordInheritanceProof(
				request,
				proofInput(
					projection,
					{ ...OWEN },
					new Map<string, readonly GovernanceFoundationRef[] | "unavailable">([
						[governanceActorKey(CAROL), [{ ...CAROL }]],
						[governanceActorKey(OWEN), [{ ...OWEN }]],
					]),
				),
			),
		).toBe("ok");
		return governanceAdmitInheritance(request, sealDecision(CAROL));
	};
	// `viewer` carries a deny: ending it sooner lifts that deny, which is the owner's to approve.
	expect(sameRole("proof-expiry-set", NOW + 1, null)).toBe("pending");
	expect(sameRole("proof-expiry-sooner", NOW + 1, NOW + 60_000)).toBe("pending");
	// Keeping it as long or longer lifts nothing.
	expect(sameRole("proof-expiry-later", NOW + 60_000, NOW + 1)).toBe("ok");
	expect(sameRole("proof-expiry-permanent", null, NOW + 1)).toBe("ok");
});

test("the post-state lookup keeps the first row per scope and subject", () => {
	// Ada holds two rows on p1 (not reachable through the SQL primary keys, but the proof's
	// contract): the comparison must pair each with the FIRST post-state row for (p1, Ada), as a
	// linear search did. viewer carries a deny, editor does not.
	const decide = (requestId: string, roles: readonly string[]) => {
		const request = approve(grant(requestId), CAROL);
		expect(
			governanceRecordInheritanceProof(
				request,
				proofInput(
					{
						memberships: roles.map((policyRole) => ({
							scope: { type: "project", id: "p1" },
							subject: { ...ADA },
							policyRole,
							expiresAt: null,
						})),
						identityAssignments: [],
						owners: [],
						resourceType: "project",
					},
					{ ...OWEN },
					new Map<string, readonly GovernanceFoundationRef[] | "unavailable">([
						[governanceActorKey(CAROL), [{ ...CAROL }]],
						[governanceActorKey(OWEN), [{ ...OWEN }]],
					]),
				),
			),
		).toBe("ok");
		return governanceAdmitInheritance(request, sealDecision(CAROL));
	};
	// First row viewer: the editor row is compared with viewer (no deny lost) -> admitted.
	expect(decide("proof-first-viewer", ["project_viewer", "project_editor"])).toBe("ok");
	// First row editor: the viewer row is compared with editor, so its deny reads as removed and the
	// owner must approve. A last-row-wins index would answer the opposite in both cases.
	expect(decide("proof-first-editor", ["project_editor", "project_viewer"])).toBe("pending");
});

test("the proof stays linear in the tenant's membership rows", () => {
	// 40,000 rows took about 7 s when each row searched the whole post-state.
	const memberships: GovernanceProjection["memberships"][number][] = [];
	for (let index = 0; index < 40_000; index += 1)
		memberships.push({
			scope: { type: "project", id: `bulk-${Math.floor(index / 100)}` },
			subject: { type: "user", id: `u-${index % 100}` },
			policyRole: "project_editor",
			expiresAt: null,
		});
	const request = approve(grant("proof-linear"), CAROL);
	const started = performance.now();
	expect(
		governanceRecordInheritanceProof(
			request,
			proofInput(
				{ memberships, identityAssignments: [], owners: [], resourceType: "project" },
				{ ...OWEN },
				new Map([[governanceActorKey(CAROL), [{ ...CAROL }]]]),
			),
		),
	).toBe("ok");
	expect(performance.now() - started).toBeLessThan(2_000);
});

test("a prior owner blocked by foreign ownership is not admitted", () => {
	const request = transferFrom("proof-prior-blocked", ADA);
	expect(
		governanceRecordInheritanceProof(request, {
			policy: splitResourcePolicy(),
			inheritingTypes: new Set(["document"]),
			chain: [{ type: "project", id: "p1" }],
			projection: poisonProjection(),
			memberRoles: { reader: "project_reader" },
			ownershipRole: "project_owner",
			owner: { ...ADA },
			targetKind: "user",
			closures: new Map([
				[governanceActorKey(ADA), [{ ...ADA }]],
				[governanceActorKey(BOB), [{ ...BOB }]],
			]),
		}),
	).toBe("ok");
	expect(governanceDsActorResult(request, ADA)).toBe("forbidden");
	expect(governanceAdmitInheritance(request, sealDecision(CAROL))).toEqual({
		kind: "forbidden",
		code: "NOT_GRANTED",
	});
});

test("a prior owner is admitted exactly when that actor proof passes", () => {
	const closures = new Map<string, readonly GovernanceFoundationRef[] | "unavailable">([
		[governanceActorKey(OWEN), [{ ...OWEN }]],
		[governanceActorKey(BOB), [{ ...BOB }]],
	]);
	const owned = transfer("proof-prior-owned", { mode: "none" });
	expect(
		governanceRecordInheritanceProof(
			owned,
			proofInput(
				{
					memberships: [],
					identityAssignments: [],
					owners: [
						{
							scope: { type: "project", id: "p1" },
							subject: { ...OWEN },
							ownershipRole: "project_owner",
						},
					],
					resourceType: "project",
				},
				{ ...OWEN },
				closures,
			),
		),
	).toBe("ok");
	expectPriorAdmission(owned, OWEN);
	const bare = transfer("proof-prior-primary-role", { mode: "none" });
	expect(
		governanceRecordInheritanceProof(
			bare,
			proofInput(
				{
					memberships: [],
					identityAssignments: [],
					owners: [{ scope: { type: "project", id: "p1" }, subject: { ...OWEN } }],
					resourceType: "project",
				},
				{ ...OWEN },
				closures,
			),
		),
	).toBe("ok");
	expectPriorAdmission(bare, OWEN);
});

test("a retired fact path fails closed and dotted request keys stay omitted", () => {
	expect(governanceSessionFactFree("subject.type")).toBe("unavailable");
	expect(governanceSessionFactFree("session.actor")).toBe("unavailable");
	expect(governanceSessionFactFree("not a path")).toBe("unavailable");
	const copied = governanceSessionFreeAttributes({
		region: "eu",
		"resource.region": "eu",
		"context.request": "hidden-request",
		"subject.request": "hidden-ambiguous",
	});
	expect(copied).toEqual({ region: "eu", "resource.region": "eu" });
	expect(Object.hasOwn(copied, "context.request")).toBe(false);
	expect(Object.hasOwn(copied, "subject.request")).toBe(false);
});

test("hierarchy runtime is limited to the factory policy store", async () => {
	const policyStore = { kind: "policy-store" };
	const otherStore = { kind: "other-store" };
	const pointer = { epoch: "epoch-1" };
	const version = { policy: "p7" };
	const tenantRoles = [{ name: "project_owner" }];
	const read = { pointer, version, tenantRoles } as unknown as TransactionPolicyState;
	const evaluatedAt = "2026-11-16T00:00:00.000Z";
	expect(transactionHierarchyRuntime(policyStore, TENANT, read, evaluatedAt)).toBeUndefined();
	let unmatched: unknown = "unset";
	let matched: unknown = "unset";
	let built: unknown;
	const access = {
		policy: POLICY,
		resources: { project: { memberRoles: MEMBER_ROLES, ownershipRole: "project_owner" } },
		compiledRuntime: {
			policyIssuer: '["app","rolebook"]',
			activeGeneration: "1",
			activeDigest: "p7",
			tenantRolesRevision: "0",
		},
	};
	const bridge = {
		policyStore,
		definitionResources: access.resources,
		buildFromStoredState(input: {
			tenantId: string;
			pointer: unknown;
			version: unknown;
			tenantRoles: unknown;
			evaluatedAt: string;
		}) {
			built = input;
			return { runtime: { access } };
		},
	} as unknown as NonNullable<Parameters<typeof createGovernedSharing>[2]>;
	const attachment: GovernanceAttachment = {
		binding: { executor: {}, identity: {} },
		gate: { beforeMutation: () => "required" },
		requestTtlMs: 60_000,
		async run(_context, work) {
			const session: GovernanceSession = {
				now: async () => {
					throw new Error("clock was read");
				},
				restoreEpoch: async () => {
					throw new Error("epoch was read");
				},
				governingRule: async () => {
					throw new Error("rule was read");
				},
				callerEligibility: async () => {
					expect(governanceRuntimeBinding(policyStore)?.types).toEqual([]);
					expect(governanceRuntimeBinding(otherStore)).toBeUndefined();
					unmatched = transactionHierarchyRuntime(otherStore, TENANT, read, evaluatedAt);
					matched = transactionHierarchyRuntime(policyStore, TENANT, read, evaluatedAt);
					return "ineligible";
				},
				callerClosure: async () => {
					throw new Error("closure was read");
				},
				ownerTransferGuards: async () => {
					throw new Error("owner guards were read");
				},
				factSources: async () => {
					throw new Error("facts were read");
				},
				load: async () => {
					throw new Error("request was loaded");
				},
				save: async () => {
					throw new Error("request was saved");
				},
				commitEffect: async () => {
					throw new Error("effect was committed");
				},
				sealEvidence: async () => {
					throw new Error("seal was read");
				},
			};
			const outcome = await work(session);
			return outcome.result;
		},
	};
	const sharing = createGovernedSharing(
		{ tenantId: TENANT, actor: { type: "user", id: "alice" } },
		attachment,
		bridge,
		TEST_GOVERNANCE_LISTING,
	);
	expect(
		await sharing.request({
			kind: "grantRole",
			requestId: "proof-bridge",
			resource: { type: "project", id: "p1", incarnation: VERSION },
			target: { type: "user", id: "bob" },
			role: "editor",
			expiresAt: null,
			prior: { kind: "absent" },
		}),
	).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(unmatched).toBeUndefined();
	expect(matched).not.toBeUndefined();
	expect(built).toEqual({
		tenantId: TENANT,
		pointer,
		version,
		tenantRoles,
		evaluatedAt,
	});
	expect(transactionHierarchyRuntime(policyStore, TENANT, read, evaluatedAt)).toBeUndefined();
});

test("a governed group source ends at the earlier of the holder and party edge deadlines", () => {
	const party = { type: "user", id: "manager" };
	const group = { type: "team", id: "staff" };
	const edge = "2099-01-01T00:00:00.000Z";
	const deadlines = new Map([
		[identityExpiryKey(group), ["2100-01-01T00:00:00.000Z"]],
		[identityExpiryKey(party, group), [edge]],
	]);
	expect(identityEnd(deadlines, party, group)).toBe(Date.parse(edge));
});
