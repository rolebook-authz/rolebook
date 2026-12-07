/**
 * The dialect-neutral rules both SQL governance attachments share: durable witness comparisons
 * (columns and instants), effect instants, load projection, policy/rule answers and evidence.
 */
import { expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	admitGovernanceFoundationRestore,
	applyGovernanceFoundationSealDecision,
	createGovernanceFoundationRequest,
	EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
	evaluateGovernanceFoundationSeal,
	governanceFoundationRequiredGuards,
	readGovernanceFoundationClock,
	recordGovernanceFoundationDecision,
	recordGovernanceFoundationReceipt,
	type GovernanceFoundationRequest,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationRef,
} from "../src/governance-foundation-types.js";
import {
	governanceFoundationApprovalInsert,
	governanceFoundationConsentInsert,
	governanceFoundationOutcomeInsert,
	governanceFoundationRequestInsert,
} from "../src/governance-rehydrate.js";
import {
	collectGovernanceIdentity,
	createGovernanceAttemptFloor,
	governanceBoundPolicyRoles,
	governanceChainParents,
	governanceClosure,
	governanceCommandKind,
	governanceConsentInvalidationBinds,
	governanceFencedAttributes,
	governanceFencedAuthority,
	governanceGroupEvidence,
	governanceSubjectOnlyIncomplete,
	governanceIdentityEvidence,
	governanceLiveMemberships,
	governanceLivePolicy,
	governanceManagementPermission,
	governanceOutcomesOpen,
	governanceOutcomeWrite,
	governancePrincipalRead,
	governancePrivateOwnerRefusal,
	governanceRequestRowBinds,
	governanceRowInsert,
	governanceRowText,
	governanceRuledAnswer,
	governanceSealPolicy,
	governanceSqlLoadFrom,
	governedEffectInstant,
	governedOutboxEntry,
	sameGovernanceApprovalWitness,
	sameGovernanceConsentWitness,
	sameGovernanceLiveWitness,
	type GovernanceCheckedPolicy,
	type GovernanceLiveWitness,
} from "../src/governance-sql-attachment.js";
import type { LocalIdentityResolution } from "../src/hierarchy-runtime.js";

const TENANT = "t1";
const PAIR = {
	policyRevision: "p7",
	tenantRoleRevision: "tr-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "g3",
};
const ALICE: GovernanceFoundationRef = { type: "user", id: "alice" };
const BOB: GovernanceFoundationRef = { type: "user", id: "bob" };
const CAROL: GovernanceFoundationRef = { type: "user", id: "carol" };
const DAVE: GovernanceFoundationRef = { type: "user", id: "dave" };
const OWEN: GovernanceFoundationRef = { type: "user", id: "owen" };
const DEADLINE = 10_000;
const clockAt = (now: number) => readGovernanceFoundationClock(() => now);
const resource = { type: "project", id: "p1", incarnation: "inc-1" };

function grant(requestId = "r1"): GovernanceFoundationRequest {
	const result = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId,
		executionKey: `ek-${requestId}`,
		requester: { ...ALICE },
		payload: {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "grantRole",
			tenantId: TENANT,
			resource,
			target: { ...BOB },
			role: "editor",
			expiresAt: null,
			prior: { kind: "absent" },
		},
		policyRolePair: { ...PAIR },
		threshold: 2,
		deadline: DEADLINE,
		restoreEpoch: "epoch-1",
	});
	if (!result.ok) throw new Error(result.disposition);
	return result.request;
}

function ownerTransfer(): GovernanceFoundationRequest {
	const result = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId: "r-owner",
		executionKey: "ek-owner",
		requester: { ...OWEN },
		payload: {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "transferOwnership",
			tenantId: TENANT,
			resource,
			target: { ...BOB },
			formerOwner: { mode: "role", role: "editor" },
			prior: { kind: "ownership", owner: { ...OWEN }, ownershipRevision: "or-1" },
		},
		policyRolePair: { ...PAIR },
		threshold: 0,
		deadline: DEADLINE,
		restoreEpoch: "epoch-1",
		ownerAuthorization: {
			now: clockAt(500),
			eligibility: "eligible",
			guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
		},
	});
	if (!result.ok) throw new Error(result.disposition);
	return result.request;
}

function decide(
	request: GovernanceFoundationRequest,
	approver: GovernanceFoundationRef,
	at: number,
): GovernanceFoundationRequest {
	const result = recordGovernanceFoundationDecision(request, {
		expectedRevision: request.revision,
		approver: { ...approver },
		decision: "approve",
		payloadDigest: request.payloadDigest,
		policyRolePair: { ...PAIR },
		principalClosure: [{ ...approver }],
		now: clockAt(at),
	});
	if (!result.ok) throw new Error(result.reason);
	return result.request;
}

function durableApprovals(request: GovernanceFoundationRequest) {
	return request.decisions.map((decision) => ({
		...governanceFoundationApprovalInsert(decision),
		recorded_at: decision.recordedAt,
	}));
}

function durableConsent(request: GovernanceFoundationRequest) {
	const row = governanceFoundationConsentInsert(request);
	if (!row || !request.ownerConsent) throw new Error("consent missing");
	return {
		...row,
		created_at: request.ownerConsent.createdAt,
		invalidation_reason: request.ownerConsent.invalidationReason,
	};
}

test("approval witnesses match every inserted column and the recorded instant, in stored order", () => {
	const request = decide(decide(grant(), DAVE, 600), CAROL, 600);
	const rows = durableApprovals(request);
	// Stored order is (recorded_at, approver_type, approver_id), not discovery order.
	expect(request.decisions.map((decision) => decision.approver.id)).toEqual(["dave", "carol"]);
	expect(sameGovernanceApprovalWitness(request.decisions, [...rows].reverse())).toBe(true);
	expect(sameGovernanceApprovalWitness(request.decisions, rows)).toBe(true);
	expect(sameGovernanceApprovalWitness([], [])).toBe(true);
	expect(sameGovernanceApprovalWitness(request.decisions, rows.slice(1))).toBe(false);
	const [first, ...rest] = rows;
	if (!first) throw new Error("rows");
	for (const changed of [
		{ recorded_at: first.recorded_at + 1 },
		{ decision: "reject" as const },
		{ principal_digest: "ff".repeat(32) },
		{ payload_digest: "ee".repeat(32) },
		{ policy_revision: "p8" },
		{ tenant_role_revision: "tr-2" },
		{ governance_rule_id: "rule-2" },
		{ governance_rule_revision: "g4" },
		{ tenant_id: "t2" },
		{ request_id: "r2" },
	]) {
		expect(
			sameGovernanceApprovalWitness(request.decisions, [{ ...first, ...changed }, ...rest]),
		).toBe(false);
	}
	// An approver swapped for another at the same instant is a different witness.
	expect(
		sameGovernanceApprovalWitness(request.decisions, [{ ...first, approver_id: "zed" }, ...rest]),
	).toBe(false);
});

test("consent witnesses match every inserted column, the creation instant and the marker", () => {
	const request = ownerTransfer();
	const row = durableConsent(request);
	expect(sameGovernanceConsentWitness(request, row)).toBe(true);
	expect(sameGovernanceConsentWitness(grant(), null)).toBe(true);
	expect(sameGovernanceConsentWitness(request, null)).toBe(false);
	expect(sameGovernanceConsentWitness(grant(), row)).toBe(false);
	for (const changed of [
		{ created_at: row.created_at + 1 },
		{ invalidation_reason: "OWNER_CONSENT_MISMATCH" },
		{ ownership_revision: "or-2" },
		{ owner_id: "mallory" },
		{ resource_incarnation: "inc-2" },
		{ governance_rule_revision: "g4" },
		{ payload_digest: "ee".repeat(32) },
	]) {
		expect(sameGovernanceConsentWitness(request, { ...row, ...changed })).toBe(false);
	}
});

test("live witnesses compare version, revision, owner and every membership in order", () => {
	const live: GovernanceLiveWitness = {
		version: "v1",
		revision: "4",
		incarnation: "inc-1",
		owner: OWEN,
		memberships: [
			{ subject: BOB, role: "editor", expiresAt: null },
			{ subject: CAROL, role: "viewer", expiresAt: 9_000 },
		],
	};
	expect(sameGovernanceLiveWitness(live, structuredClone(live))).toBe(true);
	const [first] = live.memberships;
	if (!first) throw new Error("membership");
	for (const changed of [
		{ version: "v2" },
		{ revision: "5" },
		{ incarnation: "inc-2" },
		{ owner: BOB },
		{ memberships: live.memberships.slice(1) },
		{ memberships: [first, { subject: CAROL, role: "viewer", expiresAt: 9_001 }] },
		{ memberships: [first, { subject: DAVE, role: "viewer", expiresAt: 9_000 }] },
		{ memberships: [first, { subject: CAROL, role: "editor", expiresAt: 9_000 }] },
	]) {
		expect(sameGovernanceLiveWitness(live, { ...live, ...changed })).toBe(false);
	}
	expect(
		governanceLiveMemberships([
			{ subject_type: "user", subject_id: "bob", role: "editor", expires_at: null },
			{ subject_type: "user", subject_id: "c", role: "viewer", expires_at: new Date(9_000) },
			{ subject_type: "user", subject_id: "d", role: "viewer", expires_at: "9000" },
			{ subject_type: "user", subject_id: "e", role: "viewer", expires_at: 9_000n },
			{
				subject_type: "user",
				subject_id: "f",
				role: "viewer",
				expires_at: "1970-01-01T00:00:09.000Z",
			},
		])?.map((membership) => membership.expiresAt),
	).toEqual([null, 9_000, 9_000, 9_000, 9_000]);
	for (const expires_at of [-1, 1.5, "soon", new Date(Number.NaN), {}, 2n ** 60n, "9".repeat(20)]) {
		expect(
			governanceLiveMemberships([{ subject_type: "user", subject_id: "b", role: "r", expires_at }]),
		).toBeUndefined();
	}
	expect(governanceLiveMemberships([{ subject_type: "user", subject_id: "", role: "r" }])).toBe(
		undefined,
	);
	expect(governanceRowText({ a: "x", b: "", c: 1 }, "a")).toBe("x");
	expect(governanceRowText({ a: "x", b: "", c: 1 }, "b")).toBeUndefined();
	expect(governanceRowText({ a: "x", b: "", c: 1 }, "c")).toBeUndefined();
});

test("a governed effect runs only after every floor, before the deadline and each relied expiry", () => {
	const consented = ownerTransfer();
	const createdAt = consented.ownerConsent?.createdAt ?? 0;
	expect(governedEffectInstant(createdAt, consented, undefined)).toBe(createdAt);
	expect(governedEffectInstant(createdAt - 1, consented, undefined)).toBe("unavailable");
	expect(governedEffectInstant("unavailable", consented, undefined)).toBe("unavailable");
	const decided = decide(grant(), CAROL, 700);
	expect(governedEffectInstant(700, decided, undefined)).toBe(700);
	expect(governedEffectInstant(699, decided, undefined)).toBe("unavailable");
	expect(governedEffectInstant(800, decided, 801)).toBe("unavailable");
	expect(governedEffectInstant(800, decided, undefined, 801)).toBe("unavailable");
	expect(governedEffectInstant(DEADLINE, decided, undefined)).toBe("unavailable");
	expect(governedEffectInstant(800, decided, undefined, undefined, [900])).toBe(800);
	expect(governedEffectInstant(900, decided, undefined, undefined, [900])).toBe("unavailable");
	expect(governedEffectInstant(800, decided, undefined, undefined, [-1])).toBe("unavailable");
	// A malformed recorded instant is no floor; a malformed deadline refuses.
	const malformed = {
		...decided,
		decisions: decided.decisions.map((decision) => ({ ...decision, recordedAt: -1 })),
	};
	expect(governedEffectInstant(10, malformed, undefined)).toBe(10);
	expect(governedEffectInstant(10, { ...decided, deadline: Number.NaN }, undefined)).toBe(
		"unavailable",
	);
});

test("load projects an admitted bundle and notes the attempt floor of a non-durable request", () => {
	const request = decide(grant("r-load"), CAROL, 700);
	const inserted = governanceFoundationRequestInsert(request);
	if (!inserted) throw new Error("row");
	const row = {
		...inserted,
		status: request.state,
		refusal_code: request.refusal,
		cas_revision: request.revision,
		created_at: 100,
		updated_at: 700,
	};
	const present = <T>(value: T) => ({ status: "present" as const, row: value });
	const floor = createGovernanceAttemptFloor();
	const loaded = governanceSqlLoadFrom(
		"r-load",
		{
			row,
			approvals: present(durableApprovals(request)),
			consent: { status: "absent" },
			outcomes: present([]),
		},
		floor,
	);
	if (loaded.status !== "present") throw new Error(loaded.status);
	expect(loaded.request.requestId).toBe("r-load");
	expect(loaded.cas).toBe(request.revision);
	expect([...loaded.approvalKeys]).toEqual(["user\0carol"]);
	expect(loaded.outcomeKeys.size).toBe(0);
	expect(loaded.hasConsent).toBe(false);
	expect(floor.floor()).toBe(700);
	// Unreadable reads, a row that does not rehydrate, and malformed instants are unreadable.
	for (const broken of [
		{ approvals: { status: "unreadable" as const } },
		{ consent: { status: "unreadable" as const } },
		{ outcomes: { status: "unreadable" as const } },
		{ row: { ...row, payload_digest: "nope" } },
	]) {
		expect(
			governanceSqlLoadFrom(
				"r-load",
				{
					row,
					approvals: present(durableApprovals(request)),
					consent: { status: "absent" },
					outcomes: present([]),
					...broken,
				},
				createGovernanceAttemptFloor(),
			),
		).toEqual({ status: "unreadable" });
	}
	expect(
		governanceSqlLoadFrom(
			"r-load",
			{
				row: { ...row, updated_at: 50 },
				approvals: present(durableApprovals(request)),
				consent: { status: "absent" },
				outcomes: present([]),
			},
			createGovernanceAttemptFloor(),
		),
	).toEqual({ status: "unreadable" });
	// A durable request, or a second request in the same session, does not move the floor.
	expect(floor.note("r-load", { ...row, updated_at: 900 }, true)).toBeUndefined();
	expect(floor.note("r-other", { ...row, request_id: "r-other" }, false)).toBeUndefined();
	expect(floor.note("r-load", { ...row, updated_at: 900 }, false)).toBe("ok");
	expect(floor.floor()).toBe(900);
	expect(floor.note("r-load", { ...row, request_id: "r-x" }, false)).toBe("unreadable");
});

test("load of a durably applied request keys its receipt and leaves the attempt floor unset", () => {
	const decided = decide(decide(grant("r-done"), CAROL, 600), DAVE, 600);
	const guards = Object.fromEntries(
		(governanceFoundationRequiredGuards("grantRole", "approver") ?? []).map((name) => [
			name,
			"ALLOWED",
		]),
	);
	const seal = evaluateGovernanceFoundationSeal(decided, {
		now: clockAt(1_000),
		policy: { pair: { ...PAIR }, threshold: decided.threshold },
		current: { incarnation: "inc-1", prior: structuredClone(decided.payload.prior) },
		target: { eligibility: "eligible", kind: "user" },
		parties: decided.decisions.map((decision) => ({
			approver: { ...decision.approver },
			closure: [{ ...decision.approver }],
			eligibility: "eligible" as const,
			guards: { ...guards },
		})),
	});
	if (seal.kind !== "seal") throw new Error(seal.kind);
	const sealed = applyGovernanceFoundationSealDecision(decided, seal, decided.revision);
	if (!sealed.ok) throw new Error(sealed.reason);
	const admitted = admitGovernanceFoundationRestore({ tenantId: TENANT, externalEpoch: "epoch-1" });
	if (!admitted.ok) throw new Error("admission refused");
	const receipt = recordGovernanceFoundationReceipt({
		admission: admitted.admission,
		request: sealed.request,
		ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
		now: clockAt(1_100),
	});
	if (!receipt.ok) throw new Error(receipt.reason);
	const applied = receipt.request;
	const inserted = governanceFoundationRequestInsert(applied);
	if (!inserted) throw new Error("row");
	const row = {
		...inserted,
		status: applied.state,
		refusal_code: applied.refusal,
		cas_revision: applied.revision,
		created_at: 100,
		updated_at: 1_100,
	};
	const floor = createGovernanceAttemptFloor();
	const loaded = governanceSqlLoadFrom(
		"r-done",
		{
			row,
			approvals: { status: "present", row: durableApprovals(applied) },
			consent: { status: "absent" },
			outcomes: {
				status: "present",
				row: receipt.ledger.map((outcome) => governanceFoundationOutcomeInsert(outcome)),
			},
		},
		floor,
	);
	if (loaded.status !== "present") throw new Error(loaded.status);
	expect(loaded.request.state).toBe("applied");
	expect([...loaded.outcomeKeys]).toEqual(["0\0receipt"]);
	expect([...loaded.approvalKeys].sort()).toEqual(["user\0carol", "user\0dave"]);
	// A receipt is durable: a replayed outcome must not pin a fresh attempt's instant floor.
	expect(floor.floor()).toBeUndefined();
});

test("stored request rows, outcome rows and consent invalidations bind exactly this request", () => {
	const request = ownerTransfer();
	const inserted = governanceFoundationRequestInsert(request);
	if (!inserted) throw new Error("row");
	expect(governanceRequestRowBinds(inserted, request, "ek-owner")).toBe(true);
	expect(governanceRequestRowBinds(inserted, request, "ek-other")).toBe(false);
	expect(
		governanceRequestRowBinds({ ...inserted, resource_incarnation: "x" }, request, "ek-owner"),
	).toBe(false);
	expect(
		governanceRequestRowBinds({ ...inserted, command: "grantRole" }, request, "ek-owner"),
	).toBe(false);
	const execution = { executionKey: "ek-owner", attempt: 1 };
	const outcome = (attempt: number, kind: "receipt" | "void") =>
		governanceFoundationOutcomeInsert({
			tenantId: TENANT,
			executionKey: "ek-owner",
			attempt,
			kind,
			requestId: request.requestId,
			payloadDigest: request.payloadDigest,
		});
	expect(governanceOutcomesOpen([], request, execution)).toBe(true);
	expect(governanceOutcomesOpen([outcome(0, "void")], request, execution)).toBe(true);
	expect(governanceOutcomesOpen([outcome(1, "void")], request, execution)).toBe(false);
	expect(governanceOutcomesOpen([outcome(0, "receipt")], request, execution)).toBe(false);
	expect(
		governanceOutcomesOpen([{ ...outcome(0, "void"), request_id: "r-x" }], request, execution),
	).toBe(false);
	// Only a consent already marked with this reason, for this request and resource, binds.
	expect(governanceConsentInvalidationBinds(request, "OWNER_CONSENT_MISMATCH")).toBe(false);
	const consent = request.ownerConsent;
	if (!consent) throw new Error("consent");
	const marked = {
		...request,
		ownerConsent: { ...consent, invalidationReason: "OWNER_CONSENT_MISMATCH" as const },
	};
	expect(governanceConsentInvalidationBinds(marked, "OWNER_CONSENT_MISMATCH")).toBe(true);
	expect(
		governanceConsentInvalidationBinds(
			{ ...marked, ownerConsent: { ...marked.ownerConsent, resource: { ...resource, id: "p2" } } },
			"OWNER_CONSENT_MISMATCH",
		),
	).toBe(false);
	expect(governanceConsentInvalidationBinds(grant(), "OWNER_CONSENT_MISMATCH")).toBe(false);
});

test("insert answers: an outcome race is a duplicate only for the same outcome", () => {
	const outcome = {
		tenantId: TENANT,
		executionKey: "ek",
		attempt: 0,
		kind: "receipt" as const,
		requestId: "r1",
		payloadDigest: "aa".repeat(32),
	};
	const winner = governanceFoundationOutcomeInsert(outcome);
	expect(governanceOutcomeWrite({ status: "inserted" }, outcome)).toBe("ok");
	expect(governanceOutcomeWrite({ status: "attempt_taken", winner }, outcome)).toBe("duplicate");
	expect(governanceOutcomeWrite({ status: "receipt_exists", winner }, outcome)).toBe("duplicate");
	expect(
		governanceOutcomeWrite(
			{ status: "attempt_taken", winner: { ...winner, kind: "void" } },
			outcome,
		),
	).toBe("conflict");
	expect(governanceOutcomeWrite({ status: "request_mismatch" }, outcome)).toBe("conflict");
	expect(governanceRowInsert("inserted")).toBe("ok");
	expect(governanceRowInsert("duplicate")).toBe("duplicate");
	expect(governanceRowInsert("conflict")).toBe("conflict");
});

test("rule answers, seal policy, bound roles and management permissions", () => {
	const policy = definePolicy({
		resources: { project: { actions: ["read"] } },
		roles: { viewer: { scope: "project", rules: [] } },
	});
	const staticPolicy: GovernanceCheckedPolicy = { source: "static", policy, memberRoles: {} };
	const live: GovernanceCheckedPolicy = {
		source: "live",
		policy,
		document: policy,
		memberRoles: { viewer: "project_viewer" },
		generation: "gen-1",
		tenantRoleRevision: "tr-1",
		transactionPolicy: {} as never,
	};
	const rule = {
		policyRevision: "ignored",
		tenantRoleRevision: "ignored",
		governanceRuleId: "rule-1",
		governanceRuleRevision: "g1",
		threshold: 2,
	};
	expect(governanceRuledAnswer("unavailable", live)).toEqual({ kind: "unavailable" });
	expect(governanceRuledAnswer("clear", staticPolicy)).toEqual({
		kind: "clear",
		checked: staticPolicy,
	});
	// A rule that requires approval binds the live generation, never a static policy.
	expect(governanceRuledAnswer(rule, staticPolicy)).toEqual({ kind: "unavailable" });
	const snapshot = governanceRuledAnswer(rule, live);
	expect(snapshot).toEqual({
		kind: "snapshot",
		snapshot: { ...rule, policyRevision: "gen-1", tenantRoleRevision: "tr-1" },
		checked: live,
	});
	expect(governanceSealPolicy(snapshot)).toEqual({
		pair: {
			policyRevision: "gen-1",
			tenantRoleRevision: "tr-1",
			governanceRuleId: "rule-1",
			governanceRuleRevision: "g1",
		},
		threshold: 2,
	});
	expect(governanceSealPolicy({ kind: "unavailable" })).toBe("unavailable");
	expect(governanceSealPolicy({ kind: "clear", checked: live })).toEqual({
		pair: {
			policyRevision: "cleared",
			tenantRoleRevision: "cleared",
			governanceRuleId: "cleared",
			governanceRuleRevision: "cleared",
		},
		threshold: 1,
	});
	const roles = { viewer: "project_viewer", empty: "" };
	expect(
		governanceBoundPolicyRoles(roles, "project_owner", {
			command: "transferOwnership",
			sharingRoles: ["viewer"],
		}),
	).toEqual(["project_owner", "project_viewer"]);
	expect(
		governanceBoundPolicyRoles(roles, "", { command: "transferOwnership", sharingRoles: [] }),
	).toBe("unavailable");
	for (const sharingRoles of [["missing"], ["empty"], [""]]) {
		expect(governanceBoundPolicyRoles(roles, "o", { command: "grantRole", sharingRoles })).toBe(
			"unavailable",
		);
	}
	const management = { members: "project:members", ownership: "project:ownership" };
	expect(governanceManagementPermission("transferOwnership", management)).toBe("project:ownership");
	expect(governanceManagementPermission("changeRole", management)).toBe("project:members");
	expect(governanceCommandKind("revokeMember")).toBe("revokeMember");
	expect(governanceCommandKind("issueInvitation")).toBeUndefined();
	expect(governancePrivateOwnerRefusal()).toEqual({
		eligibility: "eligible",
		guards: { "management.ownership": "NOT_GRANTED", "ownership.post_state": "NOT_GRANTED" },
	});
});

test("the live policy compiles the stored version and refuses a missing or malformed one", () => {
	const document = JSON.stringify({
		resources: { project: { actions: ["read"] } },
		roles: { project_viewer: { scope: "project", rules: [] } },
	});
	const read = {
		pointer: { generation: "gen-1" },
		version: { document },
		tenantRoles: { revision: "tr-1", roles: [] },
	} as never;
	const sharing = { resourceType: "project", memberRoles: { viewer: "project_viewer" } };
	const live = governanceLivePolicy(read, sharing);
	if (live === "unavailable" || live.source !== "live") throw new Error("not live");
	expect(live.generation).toBe("gen-1");
	expect(live.tenantRoleRevision).toBe("tr-1");
	// The stored document is a string: the compiled policy stands for it.
	expect(live.document).toBe(live.policy);
	const base = read as { pointer: object; version: object; tenantRoles: object };
	for (const broken of [
		{ ...base, version: undefined },
		{ ...base, pointer: { generation: "" } },
		{ ...base, tenantRoles: { revision: "", roles: [] } },
		{ ...base, version: { document: "{" } },
	]) {
		expect(governanceLivePolicy(broken as never, sharing)).toBe("unavailable");
	}
	// A stored document that is already a policy object (and serializes to the same policy text,
	// which is what compiles) is the policy document itself; an object whose `resources` is not an
	// object is no policy document, so the compiled policy stands for it.
	const policyObject = (resources: unknown) => {
		const parsed = { ...(JSON.parse(document) as object), resources };
		return Object.assign(parsed, { toString: () => document });
	};
	const structured = policyObject({ project: { actions: ["read"] } });
	const fromObject = governanceLivePolicy(
		{ ...base, version: { document: structured } } as never,
		sharing,
	);
	if (fromObject === "unavailable" || fromObject.source !== "live") throw new Error("not live");
	expect(fromObject.document).toBe(structured as never);
	expect(fromObject.document).not.toBe(fromObject.policy);
	const nullResources = governanceLivePolicy(
		{ ...base, version: { document: policyObject(null) } } as never,
		sharing,
	);
	if (nullResources === "unavailable" || nullResources.source !== "live")
		throw new Error("not live");
	expect(nullResources.document).toBe(nullResources.policy);
});

test("fenced resources copy declared parents and own attributes, and chains name the target", () => {
	const resource = { ancestors: [{ type: "workspace", id: "w1" }], attributes: { tier: "gold" } };
	expect(governanceFencedAuthority(resource, "4")).toEqual({
		parents: [{ type: "workspace", id: "w1" }],
		attributes: { tier: "gold" },
		hierarchyRevision: "4",
	});
	for (const [candidate, revision] of [
		[resource, ""],
		[{ attributes: {} }, "4"],
		[{ ancestors: "w1", attributes: {} }, "4"],
		[{ ancestors: [null], attributes: {} }, "4"],
		[{ ancestors: [{ type: "workspace", id: "" }], attributes: {} }, "4"],
		[{ ancestors: [], attributes: [] }, "4"],
	] as const) {
		expect(governanceFencedAuthority(candidate, revision)).toBe("unbound");
	}
	expect(governanceFencedAttributes({ attributes: { a: 1 } })).toEqual({ a: 1 });
	expect(governanceFencedAttributes({})).toBe("unbound");
	expect(governanceFencedAttributes({ attributes: null })).toBe("unbound");
	const target = { type: "doc", id: "d1" };
	const chain = [{ ref: target }, { ref: { type: "folder", id: "f1" } }];
	expect(governanceChainParents(chain, target)).toEqual([{ type: "folder", id: "f1" }]);
	expect(governanceChainParents(chain, { type: "doc", id: "d2" })).toBe("unbound");
	expect(governanceChainParents([], target)).toBe("unbound");
	expect(governanceChainParents([{ ref: target }, { ref: { type: "", id: "f" } }], target)).toBe(
		"unbound",
	);
});

test("flat evidence sources: a bound source, an explicit none, or unavailable", () => {
	expect(governanceIdentityEvidence({ identityAssignmentTable: "ia" })).toEqual({
		identityAssignmentTable: "ia",
	});
	expect(governanceIdentityEvidence({ identity: "none" })).toEqual({ identitySource: "none" });
	expect(governanceIdentityEvidence({})).toEqual({ identitySource: "unbound" });
	for (const input of [
		{ identityAssignmentTable: "" },
		{ identityAssignmentTable: "ia", identity: "none" },
		{ identity: "all" },
	]) {
		expect(governanceIdentityEvidence(input)).toBe("unavailable");
	}
	const graph = { kind: "graph" };
	const teams = new Set(["team"]);
	expect(governanceGroupEvidence(graph, teams, undefined)).toEqual({
		group: graph,
		groupSubjectTypes: teams,
	});
	expect(governanceGroupEvidence(undefined, teams, "none")).toEqual({ groupSubjectTypes: [] });
	expect(governanceGroupEvidence(graph, teams, "none")).toBe("unavailable");
	expect(governanceGroupEvidence(graph, new Set(), undefined)).toBe("unavailable");
	expect(governanceGroupEvidence(undefined, teams, undefined)).toBe("unavailable");
	expect(governanceGroupEvidence(undefined, teams, "all")).toBe("unavailable");
});

test("enrolled identity evidence: principal rows, one group level, and closures", async () => {
	const local = (
		assignments: unknown[],
		groups: GovernanceFoundationRef[] = [],
		expiries: string[] = [],
	) =>
		({
			principal: { subject: ALICE, assignments, groups },
			expiryDependencies: expiries,
		}) as unknown as LocalIdentityResolution;
	const assignment = (holder: GovernanceFoundationRef, appliesTo = "self") => ({
		subject: holder,
		role: "viewer",
		scope: { resource: { type: "project", id: "p1" }, appliesTo },
	});
	expect(governancePrincipalRead(undefined)).toEqual({ rows: [], groups: [], expiries: [] });
	expect(
		governancePrincipalRead(local([assignment(ALICE)], [CAROL, CAROL], ["2030-01-01T00:00:00Z"])),
	).toEqual({
		rows: [
			{
				subjectType: "user",
				subjectId: "alice",
				role: "viewer",
				scopeType: "project",
				scopeId: "p1",
				appliesTo: "self",
			},
		],
		groups: [CAROL],
		expiries: ["2030-01-01T00:00:00Z"],
	});
	const resolved = local([assignment(ALICE)]);
	for (const assignmentExpiries of [
		null,
		{},
		[],
		[1, 2],
		Array(1),
		["soon"],
		[Number.NaN],
		[Number.MAX_SAFE_INTEGER],
	]) {
		expect(
			governancePrincipalRead({
				...resolved,
				principal: { ...resolved.principal, assignmentExpiries },
			} as LocalIdentityResolution),
		).toBe("unavailable");
	}
	expect(governancePrincipalRead(local([assignment(ALICE, "everything")]))).toBe("unavailable");
	expect(governancePrincipalRead(local([{ ...assignment(ALICE), role: "" }]))).toBe("unavailable");
	expect(governancePrincipalRead(local([], [{ type: "team", id: "" }]))).toBe("unavailable");

	const team = { type: "team", id: "design" };
	const nested = { type: "team", id: "nested" };
	const principals = new Map([
		["alice", local([assignment(ALICE)], [team], ["2030-01-01T00:00:00Z"])],
		["bob", local([assignment(ALICE)])],
		["design", local([assignment(team)], [nested])],
	]);
	const reads: string[] = [];
	const collected = await collectGovernanceIdentity([ALICE, BOB, ALICE], async (subject) => {
		reads.push(subject.id);
		return governancePrincipalRead(principals.get(subject.id));
	});
	if (collected === "unavailable") throw new Error("unavailable");
	// Each principal is read once, groups one level deep (never `nested`), rows deduplicated.
	expect(reads).toEqual(["alice", "design", "bob"]);
	expect(collected.rows.map((row) => row.subjectId)).toEqual(["alice", "design"]);
	expect([...collected.expiries.keys()]).toEqual([JSON.stringify(["user", "alice"])]);
	expect(
		await collectGovernanceIdentity([{ type: "user", id: "" }], async () => "unavailable"),
	).toBe("unavailable");
	expect(await collectGovernanceIdentity([ALICE], async () => "unavailable")).toBe("unavailable");
	expect(
		await collectGovernanceIdentity([ALICE], async (subject) =>
			subject.id === "alice" ? governancePrincipalRead(local([], [team])) : "unavailable",
		),
	).toBe("unavailable");
	expect(governanceClosure(ALICE, [team, team, ALICE, nested])).toEqual([ALICE, team, nested]);
});

test("the governed outbox entry seals metadata over the policy, role and sharing revisions", () => {
	const request = grant("r-outbox");
	const { intent, entry } = governedOutboxEntry({
		request,
		snapshot: {
			policyRevision: "gen-1",
			tenantRoleRevision: "tr-1",
			governanceRuleId: "rule-1",
			governanceRuleRevision: "g1",
			threshold: 1,
		},
		sharingRevision: "5",
		occurredAt: 1_000,
		executionKey: "ek-r-outbox",
		environmentId: "env-1",
	});
	expect(intent).toEqual({
		environmentId: "env-1",
		scopeId: TENANT,
		actorType: "user",
		actorId: "alice",
		idempotencyKey: "ek-r-outbox",
		operation: "governance.grantRole",
		payloadDigest: request.payloadDigest,
	});
	expect(entry.sealedAt).toBe("1970-01-01T00:00:01.000Z");
	expect(entry.result).toEqual({ status: "applied", command: "grantRole", sharingRevision: "5" });
	expect(entry.metadata.revisions).toEqual([
		{ domain: "policy", scope: TENANT, revision: "gen-1" },
		{ domain: "tenantRoles", scope: TENANT, revision: "tr-1" },
		{ domain: "sharing", scope: "p1", revision: "5" },
	]);
	expect(entry.events).toEqual([
		{
			eventId: "ek-r-outbox",
			kind: "governance.grantRole",
			payload: {
				tenantId: TENANT,
				requestId: "r-outbox",
				command: "grantRole",
				resourceId: "p1",
				resourceType: "project",
				actorType: "user",
				actorId: "alice",
				sharingRevision: "5",
			},
		},
	]);
});

test("subject-only evidence is incomplete wherever a team row reaches the resource", () => {
	const policy = definePolicy({
		resources: {
			project: { actions: ["read", "manage_members"] },
			document: { parent: "project", actions: ["read", "manage_members"] },
		},
		roles: {
			project_blocked: {
				scope: "project",
				rules: [{ effect: "deny", permission: "document:manage_members" }],
			},
			project_reader: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			document_blocked: {
				scope: "document",
				rules: [{ effect: "deny", permission: "document:manage_members" }],
			},
			document_reader: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
		},
	});
	const resource = { type: "document", id: "d1" };
	const parent = { type: "project", id: "p1" };
	const team = { type: "team", id: "t1" };
	const squad = { type: "squad", id: "s1" };
	const user = { type: "user", id: "u1" };
	// The parent adapter also knows "squad"; the child adapter knows "team" and "crew".
	const types = (scopeType: string) =>
		scopeType === "project" ? new Set(["team", "squad"]) : new Set(["team", "crew"]);
	const incomplete = (
		input: {
			inheritingTypes?: ReadonlySet<string>;
			memberships?: { scope: typeof resource; subject: typeof user; policyRole: string }[];
			identity?: {
				subject: typeof user;
				role: string;
				scope: { resource: typeof resource; appliesTo: string };
			}[];
		} = {},
	) =>
		governanceSubjectOnlyIncomplete({
			groupSubjectTypes: types,
			anyGroupSubjectTypes: new Set(["team", "squad", "crew"]),
			resource,
			parents: [parent],
			inheritingTypes: input.inheritingTypes ?? new Set<string>(),
			policy,
			memberships: input.memberships ?? [],
			identityAssignments: input.identity ?? [],
		});
	// A deny-carrying team row on the resource.
	expect(
		incomplete({
			memberships: [{ scope: resource, subject: team, policyRole: "document_blocked" }],
		}),
	).toBe(true);
	// Users only: subject-only evidence is complete.
	expect(
		incomplete({
			memberships: [{ scope: resource, subject: user, policyRole: "document_blocked" }],
		}),
	).toBe(false);
	// A team role without a deny counts too: it could qualify a rejecter whose veto would be lost.
	expect(
		incomplete({
			memberships: [{ scope: resource, subject: team, policyRole: "document_reader" }],
		}),
	).toBe(true);
	// A parent membership reaches the child only when the child's type inherits.
	const onParent = [{ scope: parent, subject: team, policyRole: "project_blocked" }];
	expect(incomplete({ memberships: onParent })).toBe(false);
	expect(incomplete({ memberships: onParent, inheritingTypes: new Set(["document"]) })).toBe(true);
	// Classified by the parent adapter's own group types.
	expect(
		incomplete({
			memberships: [{ scope: parent, subject: squad, policyRole: "project_blocked" }],
			inheritingTypes: new Set(["document"]),
		}),
	).toBe(true);
	// A parent identity assignment reaches the child only with appliesTo "descendants".
	expect(
		incomplete({
			identity: [
				{ subject: team, role: "project_blocked", scope: { resource: parent, appliesTo: "self" } },
			],
		}),
	).toBe(false);
	expect(
		incomplete({
			identity: [
				{
					subject: team,
					role: "project_blocked",
					scope: { resource: parent, appliesTo: "descendants" },
				},
			],
		}),
	).toBe(true);
	// Identity assignments come from one shared source: a "crew" deny scoped to the parent is a group
	// row even though the parent adapter does not name that type.
	const crew = { type: "crew", id: "c1" };
	expect(
		incomplete({
			identity: [
				{
					subject: crew,
					role: "project_blocked",
					scope: { resource: parent, appliesTo: "descendants" },
				},
			],
		}),
	).toBe(true);
	// When the resource is an inheriting scope, the proof reads a party's rows anywhere in the
	// tenant, allow-only ones included (the assignment bound counts them): any group row counts.
	// The project is such a scope here, because documents below it inherit.
	const atProject = (
		memberships: { scope: typeof resource; subject: typeof user; policyRole: string }[],
	) =>
		governanceSubjectOnlyIncomplete({
			groupSubjectTypes: types,
			anyGroupSubjectTypes: new Set(["team", "squad", "crew"]),
			resource: parent,
			parents: [],
			inheritingTypes: new Set(["document"]),
			policy,
			memberships,
			identityAssignments: [],
		});
	expect(
		atProject([
			{ scope: { type: "document", id: "d2" }, subject: team, policyRole: "document_reader" },
		]),
	).toBe(true);
	expect(
		atProject([
			{ scope: { type: "document", id: "d2" }, subject: user, policyRole: "document_blocked" },
		]),
	).toBe(false);
	// The narrowed projection holds no such row; the adapter's probe for one stands in for it.
	expect(
		governanceSubjectOnlyIncomplete({
			groupSubjectTypes: types,
			anyGroupSubjectTypes: new Set(["team", "squad", "crew"]),
			resource: parent,
			parents: [],
			inheritingTypes: new Set(["document"]),
			policy,
			memberships: [],
			identityAssignments: [],
			tenantGroupMembership: true,
		}),
	).toBe(true);
	// The probe only matters where the proof reads the tenant.
	expect(
		governanceSubjectOnlyIncomplete({
			groupSubjectTypes: types,
			anyGroupSubjectTypes: new Set(["team", "squad", "crew"]),
			resource,
			parents: [parent],
			inheritingTypes: new Set<string>(),
			policy,
			memberships: [],
			identityAssignments: [],
			tenantGroupMembership: true,
		}),
	).toBe(false);
	// The same holds for a group's identity assignment anywhere in the tenant.
	expect(
		governanceSubjectOnlyIncomplete({
			groupSubjectTypes: types,
			anyGroupSubjectTypes: new Set(["team", "squad", "crew"]),
			resource: parent,
			parents: [],
			inheritingTypes: new Set(["document"]),
			policy,
			memberships: [],
			identityAssignments: [
				{
					subject: team,
					role: "document_reader",
					scope: { resource: { type: "document", id: "d2" }, appliesTo: "self" },
				},
			],
		}),
	).toBe(true);
	// A team elsewhere in the tenant does not reach this resource.
	expect(
		incomplete({
			memberships: [
				{ scope: { type: "document", id: "d2" }, subject: team, policyRole: "document_blocked" },
			],
		}),
	).toBe(false);
});
