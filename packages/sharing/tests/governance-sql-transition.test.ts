/**
 * The request-state transition and approval/consent inserts both SQL governance attachments run
 * through one shared rule over their store sessions. A scripted store stands in for either
 * dialect: it answers exactly what the PostgreSQL and SQLite sessions answer, and records calls,
 * so each positive and refusal branch is pinned once for both.
 */
import { expect, test } from "bun:test";
import {
	createGovernanceFoundationRequest,
	readGovernanceFoundationClock,
	recordGovernanceFoundationDecision,
	type GovernanceFoundationRequest,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	GOVERNANCE_FOUNDATION_REFUSAL_CODES,
	GOVERNANCE_FOUNDATION_REQUEST_STATES,
	type GovernanceFoundationRef,
	type GovernanceFoundationRefusalCode,
	type GovernanceFoundationRequestState,
} from "../src/governance-foundation-types.js";
import {
	governanceFoundationApprovalInsert,
	governanceFoundationConsentInsert,
} from "../src/governance-rehydrate.js";
import {
	governanceSqlApprovalInsert,
	governanceSqlConsentInsert,
	governanceSqlTransition,
	type GovernanceSqlStoreVocabulary,
	type GovernanceSqlTransitionStore,
} from "../src/governance-sql-attachment.js";
import type { GovernanceSqlWrite } from "../src/governance-store-session.js";

type State = GovernanceFoundationRequestState;
type Refusal = GovernanceFoundationRefusalCode;
type Store = GovernanceSqlTransitionStore<State, Refusal>;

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
const OWEN: GovernanceFoundationRef = { type: "user", id: "owen" };
const resource = { type: "project", id: "p1", incarnation: "inc-1" };
const clockAt = (now: number) => readGovernanceFoundationClock(() => now);

const vocabulary: GovernanceSqlStoreVocabulary<State, Refusal> = {
	isState: (value): value is State =>
		(GOVERNANCE_FOUNDATION_REQUEST_STATES as readonly string[]).includes(value),
	isRefusal: (value): value is Refusal =>
		typeof value === "string" &&
		(GOVERNANCE_FOUNDATION_REFUSAL_CODES as readonly string[]).includes(value),
};

function grant(): GovernanceFoundationRequest {
	const result = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId: "r1",
		executionKey: "ek-r1",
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
		threshold: 1,
		deadline: 10_000,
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
		deadline: 10_000,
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

/** An owner transfer whose consent already carries `reason`, being refused with `refusal`. */
function markedTransfer(reason: Refusal, refusal: Refusal = reason): GovernanceFoundationRequest {
	const request = ownerTransfer();
	const consent = request.ownerConsent;
	if (!consent) throw new Error("consent");
	return {
		...request,
		refusal,
		ownerConsent: { ...consent, invalidationReason: reason },
	};
}

function lockedRow(request: GovernanceFoundationRequest, overrides: Record<string, unknown> = {}) {
	return {
		tenant_id: request.tenantId,
		request_id: request.requestId,
		payload_digest: request.payloadDigest,
		cas_revision: 3,
		status: "open",
		refusal_code: null as string | null,
		...overrides,
	};
}

type Answers = {
	lock?: Awaited<ReturnType<Store["lockRequest"]>>;
	transition?: Awaited<ReturnType<Store["transitionRequest"]>>;
	invalidate?: Awaited<ReturnType<Store["invalidateOwnerConsent"]>>;
	approval?: { readonly status: string };
	consent?: { readonly status: string };
};

function scripted(answers: Answers) {
	const calls: [string, ...unknown[]][] = [];
	const missing = (name: string) => {
		throw new Error(`unexpected ${name}`);
	};
	const store: Store = {
		async lockRequest(tenantId, requestId) {
			calls.push(["lockRequest", tenantId, requestId]);
			return answers.lock ?? missing("lockRequest");
		},
		async transitionRequest(input) {
			calls.push(["transitionRequest", input]);
			return answers.transition ?? missing("transitionRequest");
		},
		async invalidateOwnerConsent(tenantId, requestId, reason, refusalCode) {
			calls.push(["invalidateOwnerConsent", tenantId, requestId, reason, refusalCode]);
			return answers.invalidate ?? missing("invalidateOwnerConsent");
		},
		async insertApproval(row) {
			calls.push(["insertApproval", row]);
			return answers.approval ?? missing("insertApproval");
		},
		async insertOwnerConsent(row) {
			calls.push(["insertOwnerConsent", row]);
			return answers.consent ?? missing("insertOwnerConsent");
		},
	};
	return { store, calls };
}

const updated = { status: "updated" } as const;
const conflict = { status: "conflict" } as const;

test("a state or refusal outside the store vocabulary is unavailable before any write", async () => {
	const { store, calls } = scripted({});
	const narrow: GovernanceSqlStoreVocabulary<"open" | "sealed", "EXPIRED"> = {
		isState: (value): value is "open" | "sealed" => value === "open" || value === "sealed",
		isRefusal: (value): value is "EXPIRED" => value === "EXPIRED",
	};
	const request = grant();
	expect(
		await governanceSqlTransition(store, narrow, { request, expectedCas: 0, to: "void" }),
	).toBe("unavailable");
	expect(
		await governanceSqlTransition(store, vocabulary, { request, expectedCas: 0, to: "refused" }),
	).toBe("unavailable");
	expect(calls).toEqual([]);
});

test("a non-refusal transition is one CAS write at the expected revision, without a code", async () => {
	const request = grant();
	for (const [answer, expected] of [
		[updated, "ok"],
		[conflict, "conflict"],
	] as const) {
		const { store, calls } = scripted({ transition: answer });
		expect(
			await governanceSqlTransition(store, vocabulary, { request, expectedCas: 4, to: "sealed" }),
		).toBe(expected);
		expect(calls).toEqual([
			[
				"transitionRequest",
				{ tenantId: TENANT, requestId: "r1", expectedRevision: 4, to: "sealed" },
			],
		]);
	}
});

test("a refusal that touches no consent is one CAS write carrying the refusal code", async () => {
	const request = { ...grant(), refusal: "EXPIRED" as const };
	for (const [answer, expected] of [
		[updated, "ok"],
		[conflict, "conflict"],
	] as const) {
		const { store, calls } = scripted({ transition: answer });
		expect(
			await governanceSqlTransition(store, vocabulary, { request, expectedCas: 2, to: "refused" }),
		).toBe(expected);
		expect(calls).toEqual([
			[
				"transitionRequest",
				{
					tenantId: TENANT,
					requestId: "r1",
					expectedRevision: 2,
					to: "refused",
					refusalCode: "EXPIRED",
				},
			],
		]);
	}
});

test("a consent refusal that does not bind a marked consent of this request conflicts unwritten", async () => {
	const { store, calls } = scripted({});
	// OWNER_CONSENT_MISMATCH without a marked consent, on a request without consent, and with a
	// marker whose reason differs from the refusal: none may reach the store.
	const unmarked = { ...ownerTransfer(), refusal: "OWNER_CONSENT_MISMATCH" as const };
	const noConsent = { ...grant(), refusal: "OWNER_CONSENT_MISMATCH" as const };
	const otherReason = markedTransfer("POLICY_INCOMPATIBLE", "OWNER_CONSENT_MISMATCH");
	const foreign = markedTransfer("OWNER_CONSENT_MISMATCH");
	const moved = {
		...foreign,
		ownerConsent: foreign.ownerConsent && {
			...foreign.ownerConsent,
			resource: { ...resource, id: "p2" },
		},
	};
	for (const request of [unmarked, noConsent, otherReason, moved])
		expect(
			await governanceSqlTransition(store, vocabulary, { request, expectedCas: 1, to: "refused" }),
		).toBe("conflict");
	expect(calls).toEqual([]);
});

test("a marked consent locks the request, then invalidates with the refusal as reason and code", async () => {
	for (const reason of ["OWNER_CONSENT_MISMATCH", "POLICY_INCOMPATIBLE"] as const) {
		const request = markedTransfer(reason);
		const { store, calls } = scripted({
			lock: { status: "present", row: lockedRow(request) },
			invalidate: {
				status: "invalidated",
				request: lockedRow(request, { status: "refused", refusal_code: reason, cas_revision: 4 }),
			},
		});
		expect(
			await governanceSqlTransition(store, vocabulary, { request, expectedCas: 3, to: "refused" }),
		).toBe("ok");
		expect(calls).toEqual([
			["lockRequest", TENANT, "r-owner"],
			["invalidateOwnerConsent", TENANT, "r-owner", reason, reason],
		]);
	}
});

test("the locked request must be this request at the expected revision before invalidation", async () => {
	const request = markedTransfer("OWNER_CONSENT_MISMATCH");
	const cases = [
		[{ status: "unreadable" }, "unavailable"],
		[{ status: "absent" }, "conflict"],
		[{ status: "present", row: lockedRow(request, { cas_revision: 2 }) }, "conflict"],
		[{ status: "present", row: lockedRow(request, { payload_digest: "other" }) }, "conflict"],
		[{ status: "present", row: lockedRow(request, { request_id: "r-x" }) }, "conflict"],
		[{ status: "present", row: lockedRow(request, { tenant_id: "t2" }) }, "conflict"],
	] as const;
	for (const [lock, expected] of cases) {
		const { store, calls } = scripted({ lock });
		expect(
			await governanceSqlTransition(store, vocabulary, { request, expectedCas: 3, to: "refused" }),
		).toBe(expected);
		expect(calls.map(([name]) => name)).toEqual(["lockRequest"]);
	}
});

test("post-write witnesses: only this request refused with this code, or the same earlier refusal", async () => {
	const request = markedTransfer("OWNER_CONSENT_MISMATCH");
	const refusedRow = { status: "refused", refusal_code: "OWNER_CONSENT_MISMATCH" };
	const cases: [Answers, GovernanceSqlWrite][] = [
		// A fresh invalidation whose refused row is another request, state or code is not trusted.
		[
			{
				lock: { status: "present", row: lockedRow(request) },
				invalidate: { status: "invalidated", request: lockedRow(request, { request_id: "r-x" }) },
			},
			"conflict",
		],
		[
			{
				lock: { status: "present", row: lockedRow(request) },
				invalidate: { status: "invalidated", request: lockedRow(request, { tenant_id: "t2" }) },
			},
			"conflict",
		],
		[
			{
				lock: { status: "present", row: lockedRow(request) },
				invalidate: { status: "invalidated", request: lockedRow(request, { status: "open" }) },
			},
			"conflict",
		],
		[
			{
				lock: { status: "present", row: lockedRow(request) },
				invalidate: {
					status: "invalidated",
					request: lockedRow(request, { status: "refused", refusal_code: "EXPIRED" }),
				},
			},
			"conflict",
		],
		// An earlier invalidation is a replay only when it kept this reason and already refused so.
		[
			{
				lock: { status: "present", row: lockedRow(request, refusedRow) },
				invalidate: { status: "already_invalidated", reason: "OWNER_CONSENT_MISMATCH" },
			},
			"ok",
		],
		[
			{
				lock: { status: "present", row: lockedRow(request, refusedRow) },
				invalidate: { status: "already_invalidated", reason: "POLICY_INCOMPATIBLE" },
			},
			"conflict",
		],
		[
			{
				lock: { status: "present", row: lockedRow(request) },
				invalidate: { status: "already_invalidated", reason: "OWNER_CONSENT_MISMATCH" },
			},
			"conflict",
		],
		[
			{
				lock: {
					status: "present",
					row: lockedRow(request, { status: "refused", refusal_code: "EXPIRED" }),
				},
				invalidate: { status: "already_invalidated", reason: "OWNER_CONSENT_MISMATCH" },
			},
			"conflict",
		],
		[
			{
				lock: { status: "present", row: lockedRow(request) },
				invalidate: { status: "unreadable" },
			},
			"unavailable",
		],
		[
			{ lock: { status: "present", row: lockedRow(request) }, invalidate: { status: "absent" } },
			"conflict",
		],
		[
			{
				lock: { status: "present", row: lockedRow(request) },
				invalidate: { status: "request_terminal" },
			},
			"conflict",
		],
	];
	for (const [answers, expected] of cases) {
		const { store, calls } = scripted(answers);
		expect(
			await governanceSqlTransition(store, vocabulary, { request, expectedCas: 3, to: "refused" }),
		).toBe(expected);
		// Never a plain CAS write alongside, or instead of, the indivisible invalidation.
		expect(calls.map(([name]) => name)).toEqual(["lockRequest", "invalidateOwnerConsent"]);
	}
});

test("approval inserts write the decision projection and refuse a foreign decision unwritten", async () => {
	const decided = recordGovernanceFoundationDecision(grant(), {
		expectedRevision: 0,
		approver: { ...CAROL },
		decision: "approve",
		payloadDigest: grant().payloadDigest,
		policyRolePair: { ...PAIR },
		principalClosure: [{ ...CAROL }],
		now: clockAt(600),
	});
	if (!decided.ok) throw new Error(decided.reason);
	const request = decided.request;
	const decision = request.decisions[0];
	if (!decision) throw new Error("decision");
	for (const [status, expected] of [
		["inserted", "ok"],
		["duplicate", "duplicate"],
		["request_mismatch", "conflict"],
	] as const) {
		const { store, calls } = scripted({ approval: { status } });
		expect(await governanceSqlApprovalInsert(store, request, decision)).toBe(expected);
		expect(calls).toEqual([["insertApproval", governanceFoundationApprovalInsert(decision)]]);
	}
	const { store, calls } = scripted({});
	expect(await governanceSqlApprovalInsert(store, request, { ...decision, requestId: "r-x" })).toBe(
		"conflict",
	);
	expect(await governanceSqlApprovalInsert(store, request, { ...decision, tenantId: "t2" })).toBe(
		"conflict",
	);
	expect(calls).toEqual([]);
});

test("consent inserts write the request's consent and are unavailable without one", async () => {
	const request = ownerTransfer();
	for (const [status, expected] of [
		["inserted", "ok"],
		["duplicate", "duplicate"],
		["request_mismatch", "conflict"],
	] as const) {
		const { store, calls } = scripted({ consent: { status } });
		expect(await governanceSqlConsentInsert(store, request)).toBe(expected);
		expect(calls).toEqual([["insertOwnerConsent", governanceFoundationConsentInsert(request)]]);
	}
	const { store, calls } = scripted({});
	expect(await governanceSqlConsentInsert(store, grant())).toBe("unavailable");
	expect(calls).toEqual([]);
});
