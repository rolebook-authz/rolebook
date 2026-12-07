/**
 * PROVISIONAL ROLEBOOK-74 governance FOUNDATION tests. These run against the actual pure foundation
 * modules; no adapter, store or Sharing path is mocked or involved, and nothing here is evidence
 * of SQL, hierarchy or live governance integration.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { captureSharingCommand } from "../src/commands.js";
import {
	captureGovernanceFoundationClosure,
	captureGovernanceFoundationPayload,
	captureGovernanceFoundationPriorWitness,
	governanceFoundationPayloadDigest,
} from "../src/governance-foundation-capture.js";
import {
	GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING,
	GOVERNANCE_FOUNDATION_SCHEMA,
	type GovernanceFoundationTableName,
	type GovernanceFoundationTableSpec,
	validateGovernanceFoundationSchema,
} from "../src/governance-foundation-schema.js";
import {
	admitGovernanceFoundationRestore,
	applyGovernanceFoundationReacquisition,
	applyGovernanceFoundationSealDecision,
	cancelGovernanceFoundationRequest,
	createGovernanceFoundationRequest,
	EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
	evaluateGovernanceFoundationSeal,
	governanceFoundationDecisionAdmission,
	governanceFoundationExecutionKey,
	type GovernanceFoundationOutcomeLedger,
	type GovernanceFoundationSealEvidence,
	classifyGovernanceFoundationRevokedEffect,
	governanceFoundationBeneficiary,
	governanceFoundationConsentStanding,
	governanceFoundationPrincipalDigest,
	governanceFoundationRecoveryQualified,
	governanceFoundationRequiredGuards,
	reconstructGovernanceFoundationOwnerConsent,
	governanceFoundationTransferInitiation,
	invalidateGovernanceFoundationOwnerConsent,
	governanceFoundationIndependence,
	governanceFoundationPublicStatus,
	insertGovernanceFoundationOutcome,
	lookupGovernanceFoundationOutcome,
	mapGovernanceFoundationCoreCode,
	readGovernanceFoundationClock,
	reacquireGovernanceFoundationSealedAttempt,
	recordGovernanceFoundationDecision,
	recordGovernanceFoundationReceipt,
	resolveGovernanceFoundationRequest,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_CORE_CODES,
	GOVERNANCE_FOUNDATION_GUARD_NAMES,
	GOVERNANCE_FOUNDATION_LIMITS,
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	GOVERNANCE_FOUNDATION_PUBLIC_STATUSES,
	type GovernanceFoundationRef,
	type GovernanceFoundationRequest,
} from "../src/governance-foundation-types.js";
import { MAX_OPAQUE_ID_LENGTH } from "../src/types.js";

const TENANT = "t1";
const PAIR = {
	policyRevision: "p7",
	tenantRoleRevision: "tr-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "g3",
};
const DEADLINE = 10_000;
const EPOCH = "epoch-1";

const user = (id: string): GovernanceFoundationRef => ({ type: "user", id });
const team = (id: string): GovernanceFoundationRef => ({ type: "team", id });
const ALICE = user("alice");
const BOB = user("bob");
const CAROL = user("carol");
const DAVE = user("dave");
const EVE = user("eve");
const OWEN = user("owen");
const TEAM_X = team("teamX");
const TEAM_Y = team("teamY");

const resource = () => ({ type: "project", id: "p1", incarnation: "inc-1" });

function grantPayload(target: GovernanceFoundationRef = BOB) {
	return {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "grantRole",
		tenantId: TENANT,
		resource: resource(),
		target: { ...target },
		role: "editor",
		expiresAt: null,
		prior: { kind: "absent" },
	};
}

const membershipPrior = () => ({
	kind: "membership",
	membershipId: "m1",
	role: "viewer",
	expiresAt: 5_000,
});

function changePayload(target: GovernanceFoundationRef = BOB) {
	return {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "changeRole",
		tenantId: TENANT,
		resource: resource(),
		target: { ...target },
		role: "editor",
		expiresAt: 9_000,
		prior: membershipPrior(),
	};
}

function revokePayload(target: GovernanceFoundationRef = BOB) {
	return {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "revokeMember",
		tenantId: TENANT,
		resource: resource(),
		target: { ...target },
		prior: membershipPrior(),
	};
}

function transferPayload(incoming: GovernanceFoundationRef = BOB, owner = OWEN) {
	return {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "transferOwnership",
		tenantId: TENANT,
		resource: resource(),
		target: { ...incoming },
		formerOwner: { mode: "role", role: "editor" },
		prior: { kind: "ownership", owner: { ...owner }, ownershipRevision: "or-1" },
	};
}

function create(
	payload: unknown = grantPayload(),
	overrides: Record<string, unknown> = {},
): GovernanceFoundationRequest {
	const result = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId: "r1",
		executionKey: "ek1",
		requester: { ...ALICE },
		payload,
		policyRolePair: { ...PAIR },
		threshold: 2,
		deadline: DEADLINE,
		restoreEpoch: EPOCH,
		...overrides,
	});
	if (!result.ok) throw new Error(`fixture request refused: ${result.disposition}`);
	return result.request;
}

const clockAt = (now: number) => readGovernanceFoundationClock(() => now);

function ownerAuthorization(overrides: Record<string, unknown> = {}) {
	return {
		now: clockAt(500),
		eligibility: "eligible",
		guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
		...overrides,
	};
}

function createOwnerResult(
	overrides: Record<string, unknown> = {},
	payload: unknown = transferPayload(BOB, OWEN),
) {
	return createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId: "r1",
		executionKey: "ek1",
		requester: { ...OWEN },
		payload,
		policyRolePair: { ...PAIR },
		threshold: 0,
		deadline: DEADLINE,
		restoreEpoch: EPOCH,
		ownerAuthorization: ownerAuthorization(),
		...overrides,
	});
}

/** An owner-requested transfer of p1 from Owen to Bob, with module-issued consent. */
function createOwner(overrides: Record<string, unknown> = {}): GovernanceFoundationRequest {
	const result = createOwnerResult(overrides);
	if (!result.ok) throw new Error(`fixture owner request refused: ${result.disposition}`);
	return result.request;
}

function decide(
	request: GovernanceFoundationRequest,
	approver: GovernanceFoundationRef,
	decision: "approve" | "reject" = "approve",
): GovernanceFoundationRequest {
	const result = recordGovernanceFoundationDecision(request, {
		expectedRevision: request.revision,
		approver: { ...approver },
		decision,
		payloadDigest: request.payloadDigest,
		policyRolePair: { ...PAIR },
		principalClosure: [{ ...approver }],
		now: clockAt(600),
	});
	if (!result.ok) throw new Error(`fixture decision refused: ${result.reason}`);
	return result.request;
}

interface PartyFixture {
	readonly approver: GovernanceFoundationRef;
	readonly groups?: readonly GovernanceFoundationRef[];
	/** `"unavailable"` replaces the complete closure. */
	readonly closure?: "unavailable";
	readonly eligibility?: "eligible" | "ineligible" | "unavailable";
	/** Overrides applied on top of all-`ALLOWED` for the derived required guard names. */
	readonly guards?: Readonly<Record<string, unknown>>;
	/** Replaces the guards value entirely (malformed or wrong-name evidence). */
	readonly rawGuards?: unknown;
}

function party(request: GovernanceFoundationRequest, fixture: PartyFixture) {
	const { approver, groups = [], closure, eligibility = "eligible", guards = {} } = fixture;
	const sponsor =
		governanceFoundationTransferInitiation(request) === "owner_sponsor" &&
		request.payload.command === "transferOwnership" &&
		request.payload.prior.owner.type === approver.type &&
		request.payload.prior.owner.id === approver.id;
	const required =
		governanceFoundationRequiredGuards(request.payload.command, sponsor ? "sponsor" : "approver") ??
		[];
	return {
		approver: { ...approver },
		closure: closure ?? [{ ...approver }, ...groups.map((group) => ({ ...group }))],
		eligibility,
		guards:
			"rawGuards" in fixture
				? fixture.rawGuards
				: { ...Object.fromEntries(required.map((name) => [name, "ALLOWED"])), ...guards },
	};
}

function evidence(
	request: GovernanceFoundationRequest,
	parties: readonly PartyFixture[],
	overrides: Partial<Record<keyof GovernanceFoundationSealEvidence, unknown>> = {},
): GovernanceFoundationSealEvidence {
	return {
		now: readGovernanceFoundationClock(() => 1_000),
		policy: { pair: { ...PAIR }, threshold: request.threshold },
		current: { incarnation: "inc-1", prior: structuredClone(request.payload.prior) },
		target: { eligibility: "eligible", kind: "user" },
		...(request.payload.command === "revokeMember"
			? {
					revokedRole: {
						role: request.payload.prior.role,
						policyRolePair: { ...PAIR },
						closure: [{ role: request.payload.prior.role, effects: ["allow"] }],
					},
				}
			: {}),
		...(governanceFoundationTransferInitiation(request) === "owner_consent"
			? {
					owner: {
						eligibility: "eligible",
						guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
					},
				}
			: {}),
		parties: parties.map((fixture) => party(request, fixture)),
		...overrides,
	} as GovernanceFoundationSealEvidence;
}

function admission(tenantId = TENANT, externalEpoch = EPOCH) {
	const result = admitGovernanceFoundationRestore({ tenantId, externalEpoch });
	if (!result.ok) throw new Error("fixture admission refused");
	return result.admission;
}

function sealed(request = create()): GovernanceFoundationRequest {
	let current = decide(decide(request, CAROL), DAVE);
	const decision = evaluateGovernanceFoundationSeal(
		current,
		evidence(current, [{ approver: CAROL }, { approver: DAVE }]),
	);
	const applied = applyGovernanceFoundationSealDecision(current, decision, current.revision);
	if (!applied.ok) throw new Error("fixture seal refused");
	current = applied.request;
	return current;
}

function row(attempt: number, kind: "receipt" | "void", overrides: Record<string, unknown> = {}) {
	return {
		tenantId: TENANT,
		executionKey: "ek1",
		attempt,
		kind,
		requestId: "r1",
		payloadDigest: "a".repeat(64),
		...overrides,
	};
}

function ledgerOf(...rows: ReturnType<typeof row>[]): GovernanceFoundationOutcomeLedger {
	let ledger = EMPTY_GOVERNANCE_FOUNDATION_LEDGER;
	for (const value of rows) {
		const inserted = insertGovernanceFoundationOutcome(ledger, value);
		if (!inserted.ok) throw new Error(`fixture insert refused: ${inserted.reason}`);
		ledger = inserted.ledger;
	}
	return ledger;
}

describe("closed vocabularies", () => {
	test("Core codes are exactly Core's DecisionCode union", () => {
		const source = readFileSync(new URL("../../../src/types.ts", import.meta.url), "utf8");
		const union = /export type DecisionCode =([^;]+);/.exec(source)?.[1] ?? "";
		const codes = [...union.matchAll(/"([A-Z_]+)"/g)].map((match) => match[1]);
		expect([...GOVERNANCE_FOUNDATION_CORE_CODES].sort() as string[]).toEqual(
			codes.sort() as string[],
		);
		expect(codes).toHaveLength(8);
	});

	test("opaque id bound equals Sharing's MAX_OPAQUE_ID_LENGTH", () => {
		expect(GOVERNANCE_FOUNDATION_LIMITS.opaqueIdLength).toBe(MAX_OPAQUE_ID_LENGTH);
	});

	test("lists and constants are frozen", () => {
		expect(Object.isFrozen(GOVERNANCE_FOUNDATION_PUBLIC_STATUSES)).toBe(true);
		expect(Object.isFrozen(GOVERNANCE_FOUNDATION_CORE_CODES)).toBe(true);
		expect(
			Object.isFrozen(GOVERNANCE_FOUNDATION_SCHEMA.governance_outcome.unique[0]?.columns),
		).toBe(true);
	});
});

describe("canonical immutable capture", () => {
	test("canonical text and digest ignore key order and bind every field", () => {
		const first = captureGovernanceFoundationPayload(changePayload());
		const reordered = captureGovernanceFoundationPayload(
			Object.fromEntries(Object.entries(changePayload()).reverse()),
		);
		if (!first.ok || !reordered.ok) throw new Error("capture refused");
		expect(reordered.canonical).toBe(first.canonical);
		expect(reordered.digest).toBe(first.digest);
		expect(first.digest).toBe(governanceFoundationPayloadDigest(first.payload));
		expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
		const variants = [
			{ ...changePayload(), role: "viewer" },
			{ ...changePayload(), expiresAt: null },
			{ ...changePayload(), target: CAROL },
			{ ...changePayload(), resource: { ...resource(), incarnation: "inc-2" } },
			{ ...changePayload(), prior: { ...membershipPrior(), expiresAt: null } },
		];
		for (const variant of variants) {
			const captured = captureGovernanceFoundationPayload(variant);
			if (!captured.ok) throw new Error("variant refused");
			expect(captured.digest).not.toBe(first.digest);
		}
	});

	test("captured payload is deeply frozen and independent of the caller's object", () => {
		const source = transferPayload();
		const captured = captureGovernanceFoundationPayload(source);
		if (!captured.ok || captured.payload.command !== "transferOwnership")
			throw new Error("capture refused");
		source.target.id = "mallory";
		source.prior.owner.id = "mallory";
		source.formerOwner.role = "admin";
		expect(captured.payload.target.id).toBe("bob");
		expect(captured.payload.prior.owner.id).toBe("owen");
		expect(captured.payload.formerOwner).toEqual({ mode: "role", role: "editor" });
		for (const value of [
			captured.payload,
			captured.payload.resource,
			captured.payload.target,
			captured.payload.prior,
			captured.payload.prior.owner,
			captured.payload.formerOwner,
		])
			expect(Object.isFrozen(value)).toBe(true);
	});

	test("malformed payloads are terminal INVALID_REQUEST with no partial capture", () => {
		const accessor = grantPayload();
		Object.defineProperty(accessor, "role", { get: () => "editor", enumerable: true });
		const symbolKey = { ...grantPayload(), [Symbol("x")]: 1 };
		const throwingProxy = new Proxy(grantPayload(), {
			ownKeys() {
				throw new Error("trap");
			},
		});
		const malformed: unknown[] = [
			null,
			[],
			"grantRole",
			Object.assign(Object.create({ inherited: true }), grantPayload()),
			{ ...grantPayload(), extra: 1 },
			{ ...grantPayload(), command: "issueInvitation" },
			{ ...grantPayload(), version: "rolebook.governance.request/0" },
			{ ...grantPayload(), expiresAt: Number.NaN },
			{ ...grantPayload(), expiresAt: 1.5 },
			{ ...grantPayload(), role: "" },
			{ ...grantPayload(), role: "x".repeat(129) },
			{ ...grantPayload(), prior: membershipPrior() },
			{ ...revokePayload(), role: "editor" },
			{ ...changePayload(), prior: { kind: "absent" } },
			{ ...transferPayload(), formerOwner: { mode: "none", role: "editor" } },
			{ ...transferPayload(), formerOwner: { mode: "role" } },
			transferPayload(OWEN, OWEN),
			(({ role: _role, ...rest }) => rest)(grantPayload()),
			accessor,
			symbolKey,
			throwingProxy,
		];
		for (const value of malformed)
			expect(captureGovernanceFoundationPayload(value)).toEqual({
				ok: false,
				code: "INVALID_REQUEST",
			});
	});

	test("every governed command captures; nothing else does", () => {
		for (const payload of [grantPayload(), changePayload(), revokePayload(), transferPayload()])
			expect(captureGovernanceFoundationPayload(payload).ok).toBe(true);
	});

	test("prior witness capture separates unreadable from well-formed", () => {
		expect(captureGovernanceFoundationPriorWitness(membershipPrior()) as unknown).toEqual(
			membershipPrior(),
		);
		expect(captureGovernanceFoundationPriorWitness({ kind: "absent" })).toEqual({ kind: "absent" });
		expect(captureGovernanceFoundationPriorWitness({ kind: "membership" })).toBeUndefined();
		expect(captureGovernanceFoundationPriorWitness({ kind: "absent", role: "x" })).toBeUndefined();
		expect(captureGovernanceFoundationPriorWitness({ kind: "other" })).toBeUndefined();
	});

	test("closures are dense, bounded, distinct and never empty", () => {
		expect(captureGovernanceFoundationClosure([BOB, TEAM_X])).toEqual([BOB, TEAM_X]);
		expect(captureGovernanceFoundationClosure([])).toBeUndefined();
		expect(captureGovernanceFoundationClosure([BOB, { ...BOB }])).toBeUndefined();
		const sparse: unknown[] = [BOB];
		sparse.length = 2;
		expect(captureGovernanceFoundationClosure(sparse)).toBeUndefined();
		expect(
			captureGovernanceFoundationClosure(
				Array.from({ length: GOVERNANCE_FOUNDATION_LIMITS.maxClosure + 1 }, (_, i) =>
					team(`t${i}`),
				),
			),
		).toBeUndefined();
	});
});

describe("request creation and immutability", () => {
	test("caller cannot supply digest, status, revision or decisions", () => {
		const base = {
			tenantId: TENANT,
			requestId: "r1",
			executionKey: "ek1",
			requester: ALICE,
			payload: grantPayload(),
			policyRolePair: PAIR,
			threshold: 2,
			deadline: DEADLINE,
			restoreEpoch: EPOCH,
		};
		expect(createGovernanceFoundationRequest(base).ok).toBe(true);
		// Threshold 0 is a legal configuration; every seal still needs one counted approver.
		expect(createGovernanceFoundationRequest({ ...base, threshold: 0 }).ok).toBe(true);
		for (const extra of [
			{ state: "sealed" },
			{ payloadDigest: "a".repeat(64) },
			{ revision: 9 },
			{ decisions: [] },
		])
			expect(createGovernanceFoundationRequest({ ...base, ...extra })).toEqual({
				ok: false,
				disposition: "invalid_request",
			});
		for (const bad of [
			{ threshold: -1 },
			{ threshold: 0.5 },
			{ threshold: GOVERNANCE_FOUNDATION_LIMITS.maxThreshold + 1 },
			{ deadline: Number.POSITIVE_INFINITY },
			{ payload: { ...grantPayload(), tenantId: "t2" } },
			{ policyRolePair: { policyRevision: "p7" } },
			{ requester: { type: "user" } },
		])
			expect(createGovernanceFoundationRequest({ ...base, ...bad }).ok).toBe(false);
	});

	test("request is frozen and transitions never mutate payload or role", () => {
		const request = create(changePayload());
		expect(request.state).toBe("open");
		expect(request.revision).toBe(0);
		expect(Object.isFrozen(request)).toBe(true);
		expect(() => {
			(request as { state: string }).state = "sealed";
		}).toThrow();
		expect(() => {
			(request.payload as { role: string }).role = "owner";
		}).toThrow();
		const after = decide(request, CAROL);
		expect(after).not.toBe(request);
		expect(request.decisions).toHaveLength(0);
		expect(after.payload).toBe(request.payload);
		expect(after.payloadDigest).toBe(request.payloadDigest);
		expect(after.revision).toBe(1);
		expect(Object.isFrozen(after.decisions)).toBe(true);
		expect(Object.isFrozen(after.decisions[0])).toBe(true);
	});
});

describe("approval and rejection records", () => {
	test("records hold only the approver and request facts: no session, fact or count", () => {
		const record = decide(create(), CAROL).decisions[0];
		expect(Object.keys(record ?? {}).sort()).toEqual(
			[
				"approver",
				"decision",
				"payloadDigest",
				"policyRolePair",
				"principalDigest",
				"recordedAt",
				"requestId",
				"tenantId",
			].sort(),
		);
	});

	test("one decision per exact (request, approver), whichever kind", () => {
		const request = decide(create(), CAROL);
		for (const decision of ["approve", "reject"] as const)
			expect(
				recordGovernanceFoundationDecision(request, {
					expectedRevision: request.revision,
					approver: { ...CAROL },
					decision,
					payloadDigest: request.payloadDigest,
					policyRolePair: PAIR,
					principalClosure: [CAROL],
					now: clockAt(600),
				}),
			).toEqual({ ok: false, reason: "duplicate_approver" });
	});

	test("distinct people sharing a group are distinct approvers", () => {
		const request = decide(decide(create(), CAROL), DAVE);
		expect(request.decisions.map((record) => record.approver.id)).toEqual(["carol", "dave"]);
	});

	test("requester is excluded by exact identity only", () => {
		const request = create();
		expect(
			recordGovernanceFoundationDecision(request, {
				expectedRevision: 0,
				approver: { ...ALICE },
				decision: "approve",
				payloadDigest: request.payloadDigest,
				policyRolePair: PAIR,
				principalClosure: [ALICE],
				now: clockAt(600),
			}),
		).toEqual({ ok: false, reason: "requester_cannot_decide" });
		// A different type with the same id is a different principal.
		expect(decide(request, { type: "service", id: "alice" }).decisions).toHaveLength(1);
	});

	test("decision must bind the request digest, policy pair and revision", () => {
		const request = create();
		const base = {
			expectedRevision: 0,
			approver: CAROL,
			decision: "approve",
			payloadDigest: request.payloadDigest,
			policyRolePair: PAIR,
		};
		const cases: [Record<string, unknown>, string][] = [
			[{ payloadDigest: "b".repeat(64) }, "digest_mismatch"],
			[{ policyRolePair: { ...PAIR, policyRevision: "p8" } }, "policy_pair_mismatch"],
			[{ expectedRevision: 1 }, "revision_conflict"],
			[{ decision: "abstain" }, "invalid"],
			[{ session: { mfa: true } }, "invalid"],
		];
		for (const [change, reason] of cases)
			expect(recordGovernanceFoundationDecision(request, { ...base, ...change } as never)).toEqual({
				ok: false,
				reason,
			} as never);
	});
});

describe("benefit-directional independence", () => {
	const user = (principal: GovernanceFoundationRef) => ({ principal, kind: "user" as const });
	const group = (principal: GovernanceFoundationRef) => ({ principal, kind: "group" as const });

	test("USER beneficiary: a co-member of the beneficiary's group is independent", () => {
		expect(governanceFoundationIndependence(CAROL, [CAROL, TEAM_X], ALICE, BOB, user(BOB))).toBe(
			"independent",
		);
		expect(governanceFoundationIndependence(BOB, [BOB, TEAM_X], ALICE, BOB, user(BOB))).toBe(
			"is_target",
		);
	});

	test("USER beneficiary never consults the closure, even when unavailable", () => {
		expect(governanceFoundationIndependence(CAROL, "unavailable", ALICE, BOB, user(BOB))).toBe(
			"independent",
		);
	});

	test("GROUP beneficiary: the group anywhere in the complete nested closure benefits", () => {
		// teamX reached through a nested group still counts: the closure is flattened transitively.
		expect(
			governanceFoundationIndependence(
				CAROL,
				[CAROL, TEAM_Y, team("parentOfY"), TEAM_X],
				ALICE,
				TEAM_X,
				group(TEAM_X),
			),
		).toBe("is_beneficiary");
		expect(
			governanceFoundationIndependence(DAVE, [DAVE, TEAM_Y], ALICE, TEAM_X, group(TEAM_X)),
		).toBe("independent");
		expect(
			governanceFoundationIndependence(DAVE, "unavailable", ALICE, TEAM_X, group(TEAM_X)),
		).toBe("closure_unavailable");
	});

	test("requester exclusion is exact identity, never shared groups", () => {
		expect(governanceFoundationIndependence(ALICE, [ALICE], ALICE, BOB, user(BOB))).toBe(
			"is_requester",
		);
		expect(governanceFoundationIndependence(EVE, [EVE, TEAM_Y], ALICE, BOB, user(BOB))).toBe(
			"independent",
		);
	});

	test("exact-target SELF_PROMOTION applies even with no beneficiary", () => {
		expect(governanceFoundationIndependence(BOB, [BOB], ALICE, BOB, null)).toBe("is_target");
		expect(governanceFoundationIndependence(CAROL, [CAROL, TEAM_X], ALICE, TEAM_X, null)).toBe(
			"independent",
		);
	});

	test("seal: USER Bob beneficiary — Carol sharing teamX with Bob counts", () => {
		const request = decide(decide(create(grantPayload(BOB)), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL, groups: [TEAM_X] }, { approver: DAVE }]),
			),
		).toMatchObject({ kind: "seal", required: 2, counted: 2 });
	});

	test("seal: GROUP teamX beneficiary — a nested teamX member cannot count", () => {
		const request = decide(decide(create(grantPayload(TEAM_X)), CAROL), DAVE);
		const decision = evaluateGovernanceFoundationSeal(
			request,
			evidence(
				request,
				[
					{ approver: CAROL, groups: [TEAM_Y, TEAM_X] },
					{ approver: DAVE, groups: [TEAM_Y] },
				],
				{ target: { eligibility: "eligible", kind: "group" } },
			),
		);
		expect(decision).toMatchObject({ kind: "pending", required: 2, counted: 1 });
		expect(decision.kind === "pending" && decision.countedApprovers).toEqual([DAVE]);
	});

	test("seal: GROUP beneficiary with an unavailable approver closure is unavailable", () => {
		const request = decide(decide(create(grantPayload(TEAM_X)), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL, closure: "unavailable" }, { approver: DAVE }], {
					target: { eligibility: "eligible", kind: "group" },
				}),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
	});

	test("seal: approvers sharing the requester's group still count", () => {
		const request = decide(decide(create(grantPayload(BOB)), EVE), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [
					{ approver: EVE, groups: [TEAM_Y] },
					{ approver: DAVE, groups: [TEAM_Y] },
				]),
			).kind,
		).toBe("seal");
	});

	test("transfer: incoming owner is the beneficiary, not those sharing its groups", () => {
		let request = create(transferPayload(BOB, OWEN));
		expect(governanceFoundationBeneficiary(request, "user")).toEqual({
			principal: BOB,
			kind: "user",
		});
		request = decide(decide(decide(request, OWEN), CAROL), BOB);
		const decision = evaluateGovernanceFoundationSeal(
			request,
			evidence(request, [
				{ approver: OWEN, groups: [TEAM_X] },
				{ approver: CAROL, groups: [TEAM_X] },
				{ approver: BOB, groups: [TEAM_X] },
			]),
		);
		// Owen (sponsor) and Carol count; Bob, the incoming owner, does not.
		expect(decision).toMatchObject({ kind: "seal", required: 2, counted: 2 });
		expect(decision.kind === "seal" && decision.countedApprovers).toEqual([OWEN, CAROL]);
	});

	test("transfer: former owner is not a beneficiary merely for receiving a former-owner role", () => {
		const request = create(transferPayload(BOB, OWEN));
		expect(
			governanceFoundationIndependence(
				OWEN,
				[OWEN],
				ALICE,
				BOB,
				governanceFoundationBeneficiary(request, "user") ?? null,
			),
		).toBe("independent");
	});
});

describe("named guards derived from command and mode", () => {
	test("required sets are fixed per command and party role", () => {
		expect(governanceFoundationRequiredGuards("grantRole", "approver")).toEqual([
			"management.members",
			"ceiling.next_role",
		]);
		expect(governanceFoundationRequiredGuards("changeRole", "approver")).toEqual([
			"management.members",
			"ceiling.next_role",
			"ceiling.current_role",
		]);
		expect(governanceFoundationRequiredGuards("revokeMember", "approver")).toEqual([
			"management.members",
			"ceiling.current_role",
		]);
		expect(governanceFoundationRequiredGuards("transferOwnership", "approver")).toEqual([
			"management.ownership",
		]);
		for (const role of ["sponsor", "consenter"] as const)
			expect(governanceFoundationRequiredGuards("transferOwnership", role)).toEqual([
				"management.ownership",
				"ownership.post_state",
			]);
		expect(governanceFoundationRequiredGuards("grantRole", "sponsor")).toBeUndefined();
		for (const name of ["grantRole", "changeRole", "revokeMember", "transferOwnership"] as const)
			for (const guard of governanceFoundationRequiredGuards(name, "approver") ?? [])
				expect(GOVERNANCE_FOUNDATION_GUARD_NAMES).toContain(guard);
	});

	test("omitting any required guard, adding an unrequired one, or using an array is unavailable", () => {
		const request = decide(decide(create(changePayload(BOB)), CAROL), DAVE);
		const UNAVAILABLE = { kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" };
		for (const rawGuards of [
			{ "management.members": "ALLOWED", "ceiling.next_role": "ALLOWED" },
			{
				"management.members": "ALLOWED",
				"ceiling.next_role": "ALLOWED",
				"ceiling.current_role": "ALLOWED",
				"management.ownership": "ALLOWED",
			},
			["ALLOWED", "ALLOWED", "ALLOWED"],
			"ALLOWED",
			true,
		])
			expect(
				evaluateGovernanceFoundationSeal(
					request,
					evidence(request, [{ approver: CAROL }, { approver: DAVE, rawGuards }]),
				),
			).toEqual(UNAVAILABLE as never);
	});

	test("a transfer approver cannot substitute members management for ownership management", () => {
		const request = decide(decide(create(transferPayload(BOB, OWEN)), OWEN), CAROL);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [
					{ approver: OWEN },
					{ approver: CAROL, rawGuards: { "management.members": "ALLOWED" } },
				]),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [
					{ approver: OWEN },
					{ approver: CAROL, guards: { "management.ownership": "NOT_GRANTED" } },
				]),
			),
		).toMatchObject({ kind: "pending", counted: 1 });
	});

	test("every named guard's refusal and invalid codes map for every member command", () => {
		for (const payload of [grantPayload(BOB), changePayload(BOB), revokePayload(BOB)]) {
			const request = decide(decide(create(payload), CAROL), DAVE);
			for (const name of governanceFoundationRequiredGuards(request.payload.command, "approver") ??
				[]) {
				for (const code of ["NOT_GRANTED", "EXPLICIT_DENY"])
					expect(
						evaluateGovernanceFoundationSeal(
							request,
							evidence(request, [
								{ approver: CAROL },
								{ approver: DAVE, guards: { [name]: code } },
							]),
						),
					).toMatchObject({ kind: "pending", counted: 1 });
				for (const code of [
					"INVALID_REQUEST",
					"INVALID_SUBJECT",
					"INVALID_ASSIGNMENT",
					"UNKNOWN_ROLE",
					"RESOURCE_MISMATCH",
					"PROJECTION_UNAVAILABLE",
				])
					expect(
						evaluateGovernanceFoundationSeal(
							request,
							evidence(request, [
								{ approver: CAROL },
								{ approver: DAVE, guards: { [name]: code } },
							]),
						),
					).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
			}
		}
	});
});

describe("seal evaluation", () => {
	const approved = () => decide(decide(create(), CAROL), DAVE);
	const both: PartyFixture[] = [{ approver: CAROL }, { approver: DAVE }];

	test("all eight Core codes map: only ALLOWED allows", () => {
		expect(mapGovernanceFoundationCoreCode("ALLOWED")).toEqual({ guard: "allow" });
		expect(mapGovernanceFoundationCoreCode("NOT_GRANTED")).toEqual({
			guard: "refuse",
			code: "NOT_GRANTED",
		});
		expect(mapGovernanceFoundationCoreCode("EXPLICIT_DENY")).toEqual({
			guard: "refuse",
			code: "EXPLICIT_DENY",
		});
		for (const code of [
			"INVALID_REQUEST",
			"INVALID_SUBJECT",
			"INVALID_ASSIGNMENT",
			"UNKNOWN_ROLE",
			"RESOURCE_MISMATCH",
			"PROJECTION_UNAVAILABLE",
			true,
			"allowed",
			undefined,
		])
			expect(mapGovernanceFoundationCoreCode(code)).toEqual({
				guard: "unavailable",
				code: "AUTHORITY_UNAVAILABLE",
			});
	});

	test("an unavailable approver cannot satisfy the threshold", () => {
		const request = approved();
		for (const unavailable of [
			{ approver: DAVE, guards: { "management.members": "INVALID_SUBJECT" } },
			{ approver: DAVE, eligibility: "unavailable" as const },
		])
			expect(
				evaluateGovernanceFoundationSeal(
					request,
					evidence(request, [{ approver: CAROL }, unavailable]),
				),
			).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
	});

	test("a refused or ineligible approver simply does not count", () => {
		const request = approved();
		for (const refused of [
			{ approver: DAVE, guards: { "ceiling.next_role": "EXPLICIT_DENY" } },
			{ approver: DAVE, guards: { "management.members": "NOT_GRANTED" } },
			{ approver: DAVE, eligibility: "ineligible" as const },
		])
			expect(
				evaluateGovernanceFoundationSeal(
					request,
					evidence(request, [{ approver: CAROL }, refused]),
				),
			).toMatchObject({ kind: "pending", threshold: 2, required: 2, counted: 1 });
	});

	test("evidence for an unrecorded or duplicated party is never an approval", () => {
		const request = decide(create(), CAROL);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL }, { approver: DAVE }]),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL }, { approver: CAROL }]),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
	});

	test("a closure that does not start with the approver is unavailable", () => {
		const request = approved();
		const bad = evidence(request, both);
		(bad.parties[1] as { closure: unknown[] }).closure = [TEAM_X, DAVE];
		expect(evaluateGovernanceFoundationSeal(request, bad).kind).toBe("unavailable");
	});

	test("threshold 0 never seals without one counted approver, for any command", () => {
		const open = create(grantPayload(BOB), { threshold: 0 });
		expect(evaluateGovernanceFoundationSeal(open, evidence(open, []))).toMatchObject({
			kind: "pending",
			threshold: 0,
			required: 1,
			counted: 0,
		});
		const approved = decide(open, CAROL);
		expect(
			evaluateGovernanceFoundationSeal(approved, evidence(approved, [{ approver: CAROL }])),
		).toMatchObject({
			kind: "seal",
			threshold: 0,
			required: 1,
			counted: 1,
		});
	});

	test("threshold may rise and must then be met; it never falls", () => {
		const request = approved();
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, both, { policy: { pair: PAIR, threshold: 3 } }),
			),
		).toMatchObject({ kind: "pending", threshold: 3, required: 3, counted: 2 });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, both, { policy: { pair: PAIR, threshold: 1 } }),
			),
		).toEqual({ kind: "refuse", code: "POLICY_INCOMPATIBLE" });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, both, {
					policy: { pair: { ...PAIR, governanceRuleRevision: "g4" }, threshold: 2 },
				}),
			),
		).toEqual({ kind: "refuse", code: "POLICY_INCOMPATIBLE" });
		expect(
			evaluateGovernanceFoundationSeal(request, evidence(request, both, { policy: "unavailable" }))
				.kind,
		).toBe("unavailable");
	});

	test("clock, deadline, incarnation, prior state and target outcomes", () => {
		const request = approved();
		const cases: [Partial<Record<keyof GovernanceFoundationSealEvidence, unknown>>, unknown][] = [
			[
				{ now: readGovernanceFoundationClock(undefined) },
				{ kind: "unavailable", code: "CLOCK_UNAVAILABLE" },
			],
			[{ now: { ok: true, now: Number.NaN } }, { kind: "unavailable", code: "CLOCK_UNAVAILABLE" }],
			[{ now: clockAt(DEADLINE) }, { kind: "expired" }],
			[
				{ current: { incarnation: "inc-2", prior: { kind: "absent" } } },
				{ kind: "refuse", code: "INCARNATION_MISMATCH" },
			],
			// No live incarnation at all is the same terminal answer as a different one.
			[{ current: "absent" }, { kind: "refuse", code: "INCARNATION_MISMATCH" }],
			[
				{ current: { incarnation: "inc-1", prior: membershipPrior() } },
				{ kind: "refuse", code: "PRIOR_STATE_MISMATCH" },
			],
			[
				{ current: { incarnation: "inc-1", prior: { kind: "absent", extra: 1 } } },
				{ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" },
			],
			[{ current: "unavailable" }, { kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" }],
			[
				{ target: { eligibility: "ineligible", kind: "user" } },
				{ kind: "refuse", code: "INELIGIBLE_TARGET" },
			],
			[
				{ target: { eligibility: "unavailable", kind: "user" } },
				{ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" },
			],
		];
		for (const [change, expected] of cases)
			expect(evaluateGovernanceFoundationSeal(request, evidence(request, both, change))).toEqual(
				expected as never,
			);
	});

	test("a member who left the tenant stays revocable", () => {
		const gone = { target: { eligibility: "ineligible", kind: "user" } };
		const revoked = decide(decide(create(revokePayload(BOB)), CAROL), DAVE);
		expect(evaluateGovernanceFoundationSeal(revoked, evidence(revoked, both, gone))).toMatchObject({
			kind: "seal",
		});
		// Handing access to someone ineligible is still refused, and an unread target still waits.
		const changed = decide(decide(create(changePayload(BOB)), CAROL), DAVE);
		expect(evaluateGovernanceFoundationSeal(changed, evidence(changed, both, gone))).toEqual({
			kind: "refuse",
			code: "INELIGIBLE_TARGET",
		} as never);
		expect(
			evaluateGovernanceFoundationSeal(
				revoked,
				evidence(revoked, both, { target: { eligibility: "unavailable", kind: "user" } }),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" } as never);
	});

	test("transfer by a non-owner requires a counted current-owner sponsor", () => {
		let request = create(transferPayload(BOB, OWEN));
		request = decide(decide(request, CAROL), DAVE);
		expect(evaluateGovernanceFoundationSeal(request, evidence(request, both))).toMatchObject({
			kind: "pending",
			threshold: 2,
			required: 2,
			counted: 2,
		});
		request = decide(request, OWEN);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [
					...both,
					{ approver: OWEN, guards: { "management.ownership": "NOT_GRANTED" } },
				]),
			),
		).toMatchObject({ kind: "pending", threshold: 2, required: 2, counted: 2 });
		expect(
			evaluateGovernanceFoundationSeal(request, evidence(request, [...both, { approver: OWEN }])),
		).toMatchObject({ kind: "seal", threshold: 2, required: 2, counted: 3 });
	});
});

describe("rejection, cancellation and seal terminality", () => {
	test("one qualified rejection is terminal", () => {
		let request = decide(decide(decide(create(), CAROL), DAVE), EVE, "reject");
		const decision = evaluateGovernanceFoundationSeal(
			request,
			evidence(request, [{ approver: CAROL }, { approver: DAVE }, { approver: EVE }]),
		);
		expect(decision).toEqual({ kind: "reject" });
		const applied = applyGovernanceFoundationSealDecision(request, decision, request.revision);
		if (!applied.ok) throw new Error("reject not applied");
		request = applied.request;
		expect(request.state).toBe("rejected");
		expect(
			recordGovernanceFoundationDecision(request, {
				expectedRevision: request.revision,
				approver: user("frank"),
				decision: "approve",
				payloadDigest: request.payloadDigest,
				policyRolePair: PAIR,
				principalClosure: [user("frank")],
				now: clockAt(600),
			}),
		).toEqual({ ok: false, reason: "not_open" });
		expect(
			cancelGovernanceFoundationRequest(request, {
				expectedRevision: request.revision,
				caller: ALICE,
			}),
		).toEqual({ ok: false, reason: "not_open" });
	});

	test("an unqualified rejection (beneficiary, refused guard) is not terminal", () => {
		const request = decide(
			decide(decide(create(grantPayload(TEAM_X)), CAROL), DAVE),
			EVE,
			"reject",
		);
		const decision = evaluateGovernanceFoundationSeal(
			request,
			evidence(
				request,
				[{ approver: CAROL }, { approver: DAVE }, { approver: EVE, groups: [TEAM_X] }],
				{ target: { eligibility: "eligible", kind: "group" } },
			),
		);
		expect(decision.kind).toBe("seal");
	});

	test("a rejection whose standing is unavailable or unevidenced fails closed", () => {
		const request = decide(decide(decide(create(), CAROL), DAVE), EVE, "reject");
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [
					{ approver: CAROL },
					{ approver: DAVE },
					{ approver: EVE, guards: { "management.members": "UNKNOWN_ROLE" } },
				]),
			).kind,
		).toBe("unavailable");
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL }, { approver: DAVE }]),
			).kind,
		).toBe("unavailable");
	});

	test("an approval with no seal-time evidence does not count", () => {
		const request = decide(decide(create(), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(request, evidence(request, [{ approver: CAROL }])),
		).toMatchObject({
			kind: "pending",
			threshold: 2,
			required: 2,
			counted: 1,
		});
	});

	test("an applied refusal is terminal and records its code", () => {
		const request = decide(decide(create(), CAROL), DAVE);
		const decision = evaluateGovernanceFoundationSeal(
			request,
			evidence(request, [{ approver: CAROL }, { approver: DAVE }], {
				target: { eligibility: "ineligible", kind: "user" },
			}),
		);
		const applied = applyGovernanceFoundationSealDecision(request, decision, request.revision);
		if (!applied.ok) throw new Error("refusal not applied");
		expect(applied.request.state).toBe("refused");
		expect(applied.request.refusal).toBe("INELIGIBLE_TARGET");
		expect(
			cancelGovernanceFoundationRequest(applied.request, {
				expectedRevision: applied.request.revision,
				caller: ALICE,
			}),
		).toEqual({ ok: false, reason: "not_open" });
		expect(
			evaluateGovernanceFoundationSeal(applied.request, evidence(applied.request, [])),
		).toEqual({ kind: "unavailable", code: "TRANSACTION_CONFLICT" });
	});

	test("requester-only cancellation while open", () => {
		const request = create();
		expect(
			cancelGovernanceFoundationRequest(request, { expectedRevision: 0, caller: CAROL }),
		).toEqual({ ok: false, reason: "not_requester" });
		const cancelled = cancelGovernanceFoundationRequest(request, {
			expectedRevision: 0,
			caller: { ...ALICE },
		});
		expect(cancelled.ok && cancelled.request.state).toBe("cancelled");
	});

	test("cancellation versus seal: whichever commits first wins, the other cannot", () => {
		const open = decide(decide(create(), CAROL), DAVE);
		const decision = evaluateGovernanceFoundationSeal(
			open,
			evidence(open, [{ approver: CAROL }, { approver: DAVE }]),
		);
		// Cancel commits first: the seal evaluated against the earlier revision cannot apply.
		const cancelled = cancelGovernanceFoundationRequest(open, {
			expectedRevision: open.revision,
			caller: ALICE,
		});
		if (!cancelled.ok) throw new Error("cancel refused");
		expect(
			applyGovernanceFoundationSealDecision(cancelled.request, decision, open.revision),
		).toEqual({
			ok: false,
			reason: "invalid",
		});
		expect(
			applyGovernanceFoundationSealDecision(
				cancelled.request,
				decision,
				cancelled.request.revision,
			),
		).toEqual({ ok: false, reason: "invalid" });
		// Seal commits first: the stale cancel loses the CAS, and a fresh cancel finds it sealed.
		const sealedResult = applyGovernanceFoundationSealDecision(open, decision, open.revision);
		if (!sealedResult.ok) throw new Error("seal refused");
		expect(sealedResult.request.state).toBe("sealed");
		expect(
			cancelGovernanceFoundationRequest(sealedResult.request, {
				expectedRevision: open.revision,
				caller: ALICE,
			}),
		).toEqual({ ok: false, reason: "revision_conflict" });
		expect(
			cancelGovernanceFoundationRequest(sealedResult.request, {
				expectedRevision: sealedResult.request.revision,
				caller: ALICE,
			}),
		).toEqual({ ok: false, reason: "not_open" });
	});

	test("only a decision evaluated for this exact request value can be applied", () => {
		const a = decide(decide(create(), CAROL), DAVE);
		const b = decide(decide(create(grantPayload(), { requestId: "r2" }), CAROL), DAVE);
		const forA = evaluateGovernanceFoundationSeal(
			a,
			evidence(a, [{ approver: CAROL }, { approver: DAVE }]),
		);
		expect(forA.kind).toBe("seal");
		expect(applyGovernanceFoundationSealDecision(b, forA, b.revision)).toEqual({
			ok: false,
			reason: "invalid",
		});
		expect(
			applyGovernanceFoundationSealDecision(
				a,
				{ kind: "seal", threshold: 2, required: 2, counted: 2, countedApprovers: [CAROL, DAVE] },
				a.revision,
			),
		).toEqual({ ok: false, reason: "invalid" });
		const pending = evaluateGovernanceFoundationSeal(
			a,
			evidence(a, [
				{ approver: CAROL },
				{ approver: DAVE, guards: { "management.members": "NOT_GRANTED" } },
			]),
		);
		expect(applyGovernanceFoundationSealDecision(a, pending, a.revision)).toEqual({
			ok: false,
			reason: "no_transition",
		});
	});
});

describe("owner-requested transfer: consent capture", () => {
	test("initiation mode comes only from the immutable request", () => {
		expect(governanceFoundationTransferInitiation(createOwner())).toBe("owner_consent");
		expect(governanceFoundationTransferInitiation(create(transferPayload(BOB, OWEN)))).toBe(
			"owner_sponsor",
		);
		expect(governanceFoundationTransferInitiation(create())).toBeUndefined();
	});

	test("consent binds tenant, request, digest, resource, owner, revision, full pair and time", () => {
		const request = createOwner();
		expect(request.ownerConsent).toEqual({
			tenantId: TENANT,
			requestId: "r1",
			payloadDigest: request.payloadDigest,
			resource: { type: "project", id: "p1", incarnation: "inc-1" },
			owner: OWEN,
			ownershipRevision: "or-1",
			policyRolePair: PAIR,
			createdAt: 500,
			invalidationReason: null,
		});
		expect(Object.isFrozen(request.ownerConsent)).toBe(true);
		expect(request.decisions).toHaveLength(0);
		expect(governanceFoundationConsentStanding(request)).toBe("valid");
		expect(governanceFoundationConsentStanding(create())).toBe("not_applicable");
		expect(governanceFoundationConsentStanding(create(transferPayload(BOB, OWEN)))).toBe(
			"not_applicable",
		);
	});

	test("consent cannot be asserted: owner authorization is required exactly for owner requests", () => {
		const invalid = { ok: false, disposition: "invalid_request" } as const;
		expect(createOwnerResult({ ownerAuthorization: undefined })).toEqual(invalid);
		for (const forged of [
			true,
			"ALLOWED",
			{ authorized: true },
			{ ...ownerAuthorization(), ok: true },
		])
			expect(createOwnerResult({ ownerAuthorization: forged })).toEqual(invalid);
		const { ownerAuthorization: _omitted, ...withoutAuthorization } = {
			tenantId: TENANT,
			requestId: "r1",
			executionKey: "ek1",
			requester: OWEN,
			payload: transferPayload(BOB, OWEN),
			policyRolePair: PAIR,
			threshold: 0,
			deadline: DEADLINE,
			restoreEpoch: EPOCH,
			ownerAuthorization: ownerAuthorization(),
		};
		expect(createGovernanceFoundationRequest(withoutAuthorization)).toEqual(invalid);
		expect(createOwnerResult({ requester: ALICE })).toEqual(invalid);
		expect(createOwnerResult({}, grantPayload())).toEqual(invalid);
		expect(createOwnerResult({ ownerConsent: { owner: OWEN } })).toEqual(invalid);
	});

	test("an accessor or throwing proxy cannot stand in for owner authorization", () => {
		const accessor = {
			tenantId: TENANT,
			requestId: "r1",
			executionKey: "ek1",
			requester: OWEN,
			payload: transferPayload(BOB, OWEN),
			policyRolePair: PAIR,
			threshold: 0,
			deadline: DEADLINE,
			restoreEpoch: EPOCH,
		};
		Object.defineProperty(accessor, "ownerAuthorization", {
			get: () => ownerAuthorization(),
			enumerable: true,
		});
		expect(createGovernanceFoundationRequest(accessor)).toEqual({
			ok: false,
			disposition: "invalid_request",
		});
		const trap = new Proxy(ownerAuthorization(), {
			ownKeys() {
				throw new Error("trap");
			},
		});
		expect(createOwnerResult({ ownerAuthorization: trap })).toEqual({
			ok: false,
			disposition: "invalid_request",
		});
	});

	test("creation runs the owner's named consenter guards", () => {
		const UNAVAILABLE = { ok: false, disposition: "unavailable", code: "AUTHORITY_UNAVAILABLE" };
		const cases: [Record<string, unknown>, unknown][] = [
			[
				{ guards: { "management.ownership": "NOT_GRANTED", "ownership.post_state": "ALLOWED" } },
				{ ok: false, disposition: "refused", code: "NOT_GRANTED" },
			],
			[
				{ guards: { "management.ownership": "ALLOWED", "ownership.post_state": "EXPLICIT_DENY" } },
				{ ok: false, disposition: "refused", code: "EXPLICIT_DENY" },
			],
			[
				{ eligibility: "ineligible" },
				{ ok: false, disposition: "refused", code: "OWNER_CONSENT_MISMATCH" },
			],
			[
				{
					guards: { "management.ownership": "ALLOWED", "ownership.post_state": "INVALID_SUBJECT" },
				},
				UNAVAILABLE,
			],
			// The ownership-management guard cannot be omitted.
			[{ guards: { "ownership.post_state": "ALLOWED" } }, UNAVAILABLE],
			[{ guards: { "management.ownership": "ALLOWED" } }, UNAVAILABLE],
			[{ guards: ["ALLOWED", "ALLOWED"] }, UNAVAILABLE],
			[{ eligibility: "unavailable" }, UNAVAILABLE],
			[{ eligibility: true }, UNAVAILABLE],
			[
				{ now: readGovernanceFoundationClock(undefined) },
				{ ok: false, disposition: "unavailable", code: "CLOCK_UNAVAILABLE" },
			],
			[{ now: clockAt(DEADLINE) }, { ok: false, disposition: "refused", code: "EXPIRED" }],
		];
		for (const [change, expected] of cases)
			expect(createOwnerResult({ ownerAuthorization: ownerAuthorization(change) })).toEqual(
				expected as never,
			);
	});

	test("the owner can neither approve nor reject its own request", () => {
		const request = createOwner();
		for (const decision of ["approve", "reject"] as const)
			expect(
				recordGovernanceFoundationDecision(request, {
					expectedRevision: 0,
					approver: { ...OWEN },
					decision,
					payloadDigest: request.payloadDigest,
					policyRolePair: PAIR,
					principalClosure: [OWEN],
					now: clockAt(600),
				}),
			).toEqual({ ok: false, reason: "requester_cannot_decide" });
	});
});

describe("owner-requested transfer: seal", () => {
	test("consent counts zero: threshold 0 still needs one independent non-requester, non-recipient", () => {
		const open = createOwner();
		expect(evaluateGovernanceFoundationSeal(open, evidence(open, []))).toMatchObject({
			kind: "pending",
			threshold: 0,
			required: 1,
			counted: 0,
		});
		const recipientOnly = decide(open, BOB);
		expect(
			evaluateGovernanceFoundationSeal(recipientOnly, evidence(recipientOnly, [{ approver: BOB }])),
		).toMatchObject({ kind: "pending", required: 1, counted: 0 });
		const withCarol = decide(recipientOnly, CAROL);
		const sealed = evaluateGovernanceFoundationSeal(
			withCarol,
			evidence(withCarol, [{ approver: BOB }, { approver: CAROL, groups: [TEAM_X] }]),
		);
		expect(sealed).toMatchObject({ kind: "seal", threshold: 0, required: 1, counted: 1 });
		expect(sealed.kind === "seal" && sealed.countedApprovers).toEqual([CAROL]);
	});

	test("each owner-mode approver must pass its own ownership-management guard", () => {
		const request = decide(createOwner(), CAROL);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL, guards: { "management.ownership": "NOT_GRANTED" } }]),
			),
		).toMatchObject({ kind: "pending", counted: 0 });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL, eligibility: "ineligible" }]),
			),
		).toMatchObject({ kind: "pending", counted: 0 });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [
					{ approver: CAROL, guards: { "management.ownership": "UNKNOWN_ROLE" } },
				]),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
	});

	test("captured threshold is the baseline: rise must be met, lower is incompatible", () => {
		const request = decide(decide(createOwner({ threshold: 2 }), CAROL), DAVE);
		const both = [{ approver: CAROL }, { approver: DAVE }];
		expect(evaluateGovernanceFoundationSeal(request, evidence(request, both))).toMatchObject({
			kind: "seal",
			threshold: 2,
			required: 2,
		});
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, both, { policy: { pair: PAIR, threshold: 3 } }),
			),
		).toMatchObject({ kind: "pending", threshold: 3, required: 3, counted: 2 });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, both, { policy: { pair: PAIR, threshold: 1 } }),
			),
		).toEqual({ kind: "refuse", code: "POLICY_INCOMPATIBLE" });
	});

	test("no recipient acceptance: the incoming owner neither needs to act nor can veto", () => {
		const request = decide(decide(createOwner(), CAROL), BOB, "reject");
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL }, { approver: BOB }]),
			),
		).toMatchObject({ kind: "seal", counted: 1 });
	});

	test("a qualified independent rejection is still terminal", () => {
		const request = decide(decide(createOwner(), CAROL), DAVE, "reject");
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL }, { approver: DAVE }]),
			),
		).toEqual({ kind: "reject" });
	});

	test("the sealed owner's named consenter guards are re-run; refusal or ineligibility is terminal", () => {
		const request = decide(createOwner(), CAROL);
		const allowed = { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" };
		const UNAVAILABLE = { kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" };
		const cases: [unknown, unknown][] = [
			[
				{ eligibility: "eligible", guards: { ...allowed, "management.ownership": "NOT_GRANTED" } },
				{ kind: "refuse", code: "NOT_GRANTED" },
			],
			[
				{
					eligibility: "eligible",
					guards: { ...allowed, "ownership.post_state": "EXPLICIT_DENY" },
				},
				{ kind: "refuse", code: "EXPLICIT_DENY" },
			],
			[
				{ eligibility: "ineligible", guards: allowed },
				{ kind: "refuse", code: "OWNER_CONSENT_MISMATCH" },
			],
			[
				{
					eligibility: "eligible",
					guards: { ...allowed, "ownership.post_state": "INVALID_ASSIGNMENT" },
				},
				UNAVAILABLE,
			],
			[{ eligibility: "eligible", guards: { "ownership.post_state": "ALLOWED" } }, UNAVAILABLE],
			[{ eligibility: "unavailable", guards: allowed }, UNAVAILABLE],
			[true, UNAVAILABLE],
			[{ eligibility: "eligible", guards: allowed, consented: true }, UNAVAILABLE],
		];
		for (const [owner, expected] of cases)
			expect(
				evaluateGovernanceFoundationSeal(
					request,
					evidence(request, [{ approver: CAROL }], { owner }),
				),
			).toEqual(expected as never);
		const missing = evidence(request, [{ approver: CAROL }]) as unknown as Record<string, unknown>;
		delete missing.owner;
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				missing as unknown as GovernanceFoundationSealEvidence,
			),
		).toEqual(UNAVAILABLE as never);
	});

	test("a group can never be the incoming owner, in either mode", () => {
		const group = { target: { eligibility: "eligible", kind: "group" } };
		const owner = decide(createOwner(), CAROL);
		expect(
			evaluateGovernanceFoundationSeal(owner, evidence(owner, [{ approver: CAROL }], group)),
		).toEqual({ kind: "refuse", code: "GROUP_CANNOT_OWN" });
		const sponsor = decide(decide(create(transferPayload(BOB, OWEN)), OWEN), CAROL);
		expect(
			evaluateGovernanceFoundationSeal(
				sponsor,
				evidence(sponsor, [{ approver: OWEN }, { approver: CAROL }], group),
			),
		).toEqual({ kind: "refuse", code: "GROUP_CANNOT_OWN" });
	});
});

describe("sponsor-mode transfer", () => {
	test("positive: the current owner sponsor passes ownership management and post-state", () => {
		const request = decide(decide(create(transferPayload(BOB, OWEN)), OWEN), CAROL);
		const decision = evaluateGovernanceFoundationSeal(
			request,
			evidence(request, [{ approver: OWEN }, { approver: CAROL }]),
		);
		expect(decision).toMatchObject({ kind: "seal", counted: 2 });
	});

	test("negative: without a counted sponsor the quorum alone never seals", () => {
		const request = decide(decide(create(transferPayload(BOB, OWEN)), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: CAROL }, { approver: DAVE }]),
			),
		).toMatchObject({ kind: "pending", counted: 2 });
	});

	test("negative: a sponsor missing its post-state proof or refused management never counts", () => {
		const request = decide(decide(decide(create(transferPayload(BOB, OWEN)), OWEN), CAROL), DAVE);
		const others = [{ approver: CAROL }, { approver: DAVE }];
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [
					{ approver: OWEN, rawGuards: { "management.ownership": "ALLOWED" } },
					...others,
				]),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [
					{ approver: OWEN, guards: { "management.ownership": "NOT_GRANTED" } },
					...others,
				]),
			),
		).toMatchObject({ kind: "pending", counted: 2 });
	});

	test("sponsor mode never accepts owner consent evidence or a consent row", () => {
		const request = decide(decide(create(transferPayload(BOB, OWEN)), OWEN), CAROL);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, [{ approver: OWEN }, { approver: CAROL }], {
					owner: { eligibility: "eligible", guards: {} },
				}),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
		const stray = { ...request, ownerConsent: createOwner().ownerConsent };
		expect(governanceFoundationConsentStanding(stray)).toBe("missing_or_stray");
		expect(
			evaluateGovernanceFoundationSeal(
				stray,
				evidence(stray, [{ approver: OWEN }, { approver: CAROL }]),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
	});
});

describe("B2: owner-consent invalidation is terminal and never refreshed", () => {
	const both = [{ approver: CAROL }, { approver: DAVE }];
	const MISMATCH = { kind: "refuse", code: "OWNER_CONSENT_MISMATCH" };
	const sealable = () => decide(decide(createOwner({ threshold: 2 }), CAROL), DAVE);
	const rowOf = (request: GovernanceFoundationRequest, invalidation: unknown) => {
		const consent = request.ownerConsent;
		if (!consent) throw new Error("fixture");
		return {
			tenant_id: consent.tenantId,
			request_id: consent.requestId,
			payload_digest: consent.payloadDigest,
			resource_type: consent.resource.type,
			resource_id: consent.resource.id,
			resource_incarnation: consent.resource.incarnation,
			owner_type: consent.owner.type,
			owner_id: consent.owner.id,
			ownership_revision: consent.ownershipRevision,
			policy_revision: consent.policyRolePair.policyRevision,
			tenant_role_revision: consent.policyRolePair.tenantRoleRevision,
			governance_rule_id: consent.policyRolePair.governanceRuleId,
			governance_rule_revision: consent.policyRolePair.governanceRuleRevision,
			created_at: consent.createdAt,
			invalidation_reason: invalidation,
		};
	};

	test("a rehydrated invalidated consent is a terminal mismatch even though every binding matches", () => {
		const request = sealable();
		const rebuilt = reconstructGovernanceFoundationOwnerConsent(
			rowOf(request, "OWNER_CONSENT_MISMATCH"),
		);
		if (!rebuilt.ok) throw new Error("reconstruction refused");
		expect(rebuilt.consent.invalidationReason).toBe("OWNER_CONSENT_MISMATCH");
		const reloaded = { ...request, ownerConsent: rebuilt.consent };
		expect(governanceFoundationConsentStanding(reloaded)).toBe("mismatch");
		const decision = evaluateGovernanceFoundationSeal(reloaded, evidence(reloaded, both));
		expect(decision).toEqual(MISMATCH as never);
		const applied = applyGovernanceFoundationSealDecision(reloaded, decision, reloaded.revision);
		expect(applied.ok && [applied.request.state, applied.request.refusal]).toEqual([
			"refused",
			"OWNER_CONSENT_MISMATCH",
		]);
	});

	test("the marker column is required and closed: missing or unknown is malformed, never valid", () => {
		const request = sealable();
		const { invalidation_reason: _omitted, ...withoutMarker } = rowOf(request, null);
		for (const bad of [
			withoutMarker,
			rowOf(request, "MAYBE"),
			rowOf(request, ""),
			rowOf(request, 1),
		])
			expect(reconstructGovernanceFoundationOwnerConsent(bad)).toEqual({
				ok: false,
				reason: "malformed_row",
			});
		const clean = reconstructGovernanceFoundationOwnerConsent(rowOf(request, null));
		expect(
			clean.ok && governanceFoundationConsentStanding({ ...request, ownerConsent: clean.consent }),
		).toBe("valid");
	});

	test("invalidating an open request refuses it in the same step; a stale seal cannot win", () => {
		const open = sealable();
		const staleSeal = evaluateGovernanceFoundationSeal(open, evidence(open, both));
		expect(staleSeal.kind).toBe("seal");
		const invalidated = invalidateGovernanceFoundationOwnerConsent(open, "PRIOR_STATE_MISMATCH");
		if (invalidated.status !== "invalidated") throw new Error("not invalidated");
		const refused = invalidated.request;
		expect([refused.state, refused.refusal, refused.revision]).toEqual([
			"refused",
			"OWNER_CONSENT_MISMATCH",
			open.revision + 1,
		]);
		expect(refused.ownerConsent?.invalidationReason).toBe("PRIOR_STATE_MISMATCH");
		// Immutable bindings are untouched.
		expect({ ...refused.ownerConsent, invalidationReason: null }).toEqual(
			open.ownerConsent as never,
		);
		// The seal evaluated before invalidation cannot apply, at either revision.
		expect(applyGovernanceFoundationSealDecision(refused, staleSeal, open.revision)).toEqual({
			ok: false,
			reason: "invalid",
		});
		expect(applyGovernanceFoundationSealDecision(refused, staleSeal, refused.revision)).toEqual({
			ok: false,
			reason: "invalid",
		});
		expect(evaluateGovernanceFoundationSeal(refused, evidence(refused, both))).toEqual({
			kind: "unavailable",
			code: "TRANSACTION_CONFLICT",
		});
		expect(
			cancelGovernanceFoundationRequest(refused, {
				expectedRevision: refused.revision,
				caller: OWEN,
			}),
		).toEqual({ ok: false, reason: "not_open" });
		// Rehydrating the stored row of the refused request still cannot produce a valid consent.
		const rebuilt = reconstructGovernanceFoundationOwnerConsent(
			rowOf(refused, "PRIOR_STATE_MISMATCH"),
		);
		expect(
			rebuilt.ok && governanceFoundationConsentStanding({ ...open, ownerConsent: rebuilt.consent }),
		).toBe("mismatch");
	});

	test("repeated invalidation keeps the first reason; nothing refreshes it", () => {
		const first = invalidateGovernanceFoundationOwnerConsent(sealable(), "POLICY_INCOMPATIBLE");
		if (first.status !== "invalidated") throw new Error("not invalidated");
		for (const reason of ["OWNER_CONSENT_MISMATCH", "EXPIRED", "POLICY_INCOMPATIBLE"])
			expect(invalidateGovernanceFoundationOwnerConsent(first.request, reason)).toEqual({
				status: "already_invalidated",
				reason: "POLICY_INCOMPATIBLE",
			});
	});

	test("a sealed request can be invalidated at effect time and then never yields a receipt", () => {
		const open = sealable();
		const decision = evaluateGovernanceFoundationSeal(open, evidence(open, both));
		const sealedResult = applyGovernanceFoundationSealDecision(open, decision, open.revision);
		if (!sealedResult.ok) throw new Error("seal refused");
		const invalidated = invalidateGovernanceFoundationOwnerConsent(
			sealedResult.request,
			"OWNER_CONSENT_MISMATCH",
		);
		if (invalidated.status !== "invalidated") throw new Error("not invalidated");
		expect(invalidated.request.state).toBe("refused");
		const receipt = (request: GovernanceFoundationRequest) =>
			recordGovernanceFoundationReceipt({
				admission: admission(),
				request,
				ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
				now: clockAt(2_000),
			});
		expect(receipt(invalidated.request)).toEqual({ ok: false, reason: "not_sealed" });
		// Even a sealed request rehydrated with the invalidated marker (inconsistent storage) cannot.
		const inconsistent = {
			...sealedResult.request,
			ownerConsent: invalidated.request.ownerConsent,
		};
		expect(receipt(inconsistent)).toEqual({ ok: false, reason: "owner_consent_invalid" });
		expect(receipt(sealedResult.request).ok).toBe(true);
	});

	test("only an open or sealed owner request with a consent can be invalidated", () => {
		expect(invalidateGovernanceFoundationOwnerConsent(create(), "EXPIRED")).toEqual({
			status: "absent",
		});
		expect(
			invalidateGovernanceFoundationOwnerConsent(create(transferPayload(BOB, OWEN)), "EXPIRED"),
		).toEqual({ status: "absent" });
		const open = sealable();
		const cancelled = cancelGovernanceFoundationRequest(open, {
			expectedRevision: open.revision,
			caller: OWEN,
		});
		if (!cancelled.ok) throw new Error("cancel refused");
		expect(invalidateGovernanceFoundationOwnerConsent(cancelled.request, "EXPIRED")).toEqual({
			status: "request_terminal",
			state: "cancelled",
		});
		for (const reason of ["MAYBE", undefined, null, 1])
			expect(invalidateGovernanceFoundationOwnerConsent(open, reason)).toEqual({
				status: "invalid",
			});
	});

	test("recovery from an invalidated consent requires a new request", () => {
		const invalidated = invalidateGovernanceFoundationOwnerConsent(
			sealable(),
			"OWNER_CONSENT_MISMATCH",
		);
		if (invalidated.status !== "invalidated") throw new Error("not invalidated");
		const replacement = createOwner({ requestId: "r2", executionKey: "ek2", threshold: 2 });
		expect(replacement.ownerConsent?.invalidationReason).toBeNull();
		expect(governanceFoundationConsentStanding(replacement)).toBe("valid");
		// The old consent cannot be attached to the new request.
		expect(
			governanceFoundationConsentStanding({
				...replacement,
				ownerConsent: invalidated.request.ownerConsent,
			}),
		).toBe("mismatch");
	});
});

describe("owner consent: missing/stray unavailable, sealed mismatch terminal, no refresh", () => {
	const sealable = () => decide(decide(createOwner({ threshold: 2 }), CAROL), DAVE);
	const both = [{ approver: CAROL }, { approver: DAVE }];
	const MISMATCH = { kind: "refuse", code: "OWNER_CONSENT_MISMATCH" };
	const UNAVAILABLE = { kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" };

	test("validity is by value: a consent reconstructed from its stored row is valid", () => {
		const request = sealable();
		const consent = request.ownerConsent;
		if (!consent) throw new Error("fixture");
		const row = {
			tenant_id: consent.tenantId,
			request_id: consent.requestId,
			payload_digest: consent.payloadDigest,
			resource_type: consent.resource.type,
			resource_id: consent.resource.id,
			resource_incarnation: consent.resource.incarnation,
			owner_type: consent.owner.type,
			owner_id: consent.owner.id,
			ownership_revision: consent.ownershipRevision,
			policy_revision: consent.policyRolePair.policyRevision,
			tenant_role_revision: consent.policyRolePair.tenantRoleRevision,
			governance_rule_id: consent.policyRolePair.governanceRuleId,
			governance_rule_revision: consent.policyRolePair.governanceRuleRevision,
			created_at: consent.createdAt,
			invalidation_reason: null,
		};
		const rebuilt = reconstructGovernanceFoundationOwnerConsent(row);
		if (!rebuilt.ok) throw new Error("reconstruction refused");
		expect(rebuilt.consent).toEqual(consent);
		expect(rebuilt.consent).not.toBe(consent);
		const reloaded = { ...request, ownerConsent: rebuilt.consent };
		expect(governanceFoundationConsentStanding(reloaded)).toBe("valid");
		expect(evaluateGovernanceFoundationSeal(reloaded, evidence(reloaded, both)).kind).toBe("seal");
		// Every binding column is checked: each single-column change is a terminal mismatch.
		const changes: Record<string, unknown> = {
			tenant_id: "t2",
			request_id: "r2",
			payload_digest: "b".repeat(64),
			resource_type: "folder",
			resource_id: "p2",
			resource_incarnation: "inc-2",
			owner_type: "service",
			owner_id: "mallory",
			ownership_revision: "or-2",
			policy_revision: "p8",
			tenant_role_revision: "tr-2",
			governance_rule_id: "rule-2",
			governance_rule_revision: "g4",
			created_at: DEADLINE,
		};
		for (const [column, value] of Object.entries(changes)) {
			const changed = reconstructGovernanceFoundationOwnerConsent({ ...row, [column]: value });
			if (!changed.ok) throw new Error(`reconstruction refused for ${column}`);
			const tampered = { ...request, ownerConsent: changed.consent };
			expect(governanceFoundationConsentStanding(tampered)).toBe("mismatch");
			expect(evaluateGovernanceFoundationSeal(tampered, evidence(tampered, both))).toEqual(
				MISMATCH as never,
			);
		}
		// Unreadable rows are malformed (unavailable), never a mismatch or a valid consent.
		for (const bad of [
			{ ...row, created_at: "500" },
			{ ...row, payload_digest: "nothex" },
			{ ...row, owner_id: "" },
			{ ...row, extra: 1 },
			(({ governance_rule_id: _rule, ...rest }) => rest)(row),
			null,
		])
			expect(reconstructGovernanceFoundationOwnerConsent(bad)).toEqual({
				ok: false,
				reason: "malformed_row",
			});
	});

	test("a missing consent row in owner mode is unavailable and never falls back to sponsor mode", () => {
		const stripped = { ...sealable(), ownerConsent: null };
		expect(governanceFoundationConsentStanding(stripped)).toBe("missing_or_stray");
		expect(evaluateGovernanceFoundationSeal(stripped, evidence(stripped, both))).toEqual(
			UNAVAILABLE as never,
		);
		const withoutOwnerEvidence = evidence(stripped, both) as unknown as Record<string, unknown>;
		delete withoutOwnerEvidence.owner;
		expect(
			evaluateGovernanceFoundationSeal(
				stripped,
				withoutOwnerEvidence as unknown as GovernanceFoundationSealEvidence,
			),
		).toEqual(UNAVAILABLE as never);
	});

	test("a genuine consent from another request is a sealed mismatch", () => {
		const request = sealable();
		const swapped = { ...request, ownerConsent: createOwner({ requestId: "r2" }).ownerConsent };
		expect(evaluateGovernanceFoundationSeal(swapped, evidence(swapped, both))).toEqual(
			MISMATCH as never,
		);
	});

	test("a tampered payload or pair on the request is a sealed mismatch", () => {
		const request = sealable();
		if (request.payload.command !== "transferOwnership") throw new Error("fixture");
		for (const payload of [
			{ ...request.payload, target: CAROL },
			{ ...request.payload, formerOwner: { mode: "none" as const } },
		]) {
			const tampered = { ...request, payload: Object.freeze(payload) };
			expect(evaluateGovernanceFoundationSeal(tampered, evidence(tampered, both))).toEqual(
				MISMATCH as never,
			);
		}
		const otherPair = { ...PAIR, tenantRoleRevision: "tr-9" };
		const tamperedPair = { ...request, policyRolePair: otherPair };
		expect(
			evaluateGovernanceFoundationSeal(
				tamperedPair,
				evidence(tamperedPair, both, { policy: { pair: otherPair, threshold: 2 } }),
			),
		).toEqual(MISMATCH as never);
	});

	test("changed current facts are terminal and never refreshed", () => {
		const request = sealable();
		const changed: [Partial<Record<keyof GovernanceFoundationSealEvidence, unknown>>, string][] = [
			[
				{ current: { incarnation: "inc-2", prior: structuredClone(request.payload.prior) } },
				"INCARNATION_MISMATCH",
			],
			[
				{
					current: {
						incarnation: "inc-1",
						prior: { kind: "ownership", owner: CAROL, ownershipRevision: "or-1" },
					},
				},
				"PRIOR_STATE_MISMATCH",
			],
			[
				{
					current: {
						incarnation: "inc-1",
						prior: { kind: "ownership", owner: OWEN, ownershipRevision: "or-2" },
					},
				},
				"PRIOR_STATE_MISMATCH",
			],
			[
				{ policy: { pair: { ...PAIR, governanceRuleRevision: "g4" }, threshold: 2 } },
				"POLICY_INCOMPATIBLE",
			],
			[
				{ policy: { pair: { ...PAIR, tenantRoleRevision: "tr-9" }, threshold: 2 } },
				"POLICY_INCOMPATIBLE",
			],
			[
				{ policy: { pair: { ...PAIR, governanceRuleId: "rule-9" }, threshold: 2 } },
				"POLICY_INCOMPATIBLE",
			],
		];
		for (const [change, code] of changed) {
			const decision = evaluateGovernanceFoundationSeal(request, evidence(request, both, change));
			expect(decision).toEqual({ kind: "refuse", code } as never);
			const refused = applyGovernanceFoundationSealDecision(request, decision, request.revision);
			if (!refused.ok) throw new Error("refusal not applied");
			expect(refused.request.state).toBe("refused");
			expect(
				evaluateGovernanceFoundationSeal(refused.request, evidence(refused.request, both)),
			).toEqual({ kind: "unavailable", code: "TRANSACTION_CONFLICT" });
		}
	});

	test("owner cancellation races seal under the same revision check", () => {
		const request = sealable();
		const decision = evaluateGovernanceFoundationSeal(request, evidence(request, both));
		const cancelled = cancelGovernanceFoundationRequest(request, {
			expectedRevision: request.revision,
			caller: OWEN,
		});
		if (!cancelled.ok) throw new Error("owner cancel refused");
		expect(
			applyGovernanceFoundationSealDecision(cancelled.request, decision, request.revision),
		).toEqual({ ok: false, reason: "invalid" });
		expect(
			cancelGovernanceFoundationRequest(request, {
				expectedRevision: request.revision,
				caller: BOB,
			}),
		).toEqual({ ok: false, reason: "not_requester" });
	});

	test("a seal decision does not apply to a structural copy of its request", () => {
		const request = sealable();
		const decision = evaluateGovernanceFoundationSeal(request, evidence(request, both));
		expect(decision.kind).toBe("seal");
		expect(
			applyGovernanceFoundationSealDecision({ ...request }, decision, request.revision),
		).toEqual({ ok: false, reason: "invalid" });
	});

	test("sealed owner transfer: receipt, replay after deadline, privacy, restore gate", () => {
		const open = sealable();
		const decision = evaluateGovernanceFoundationSeal(open, evidence(open, both));
		const applied = applyGovernanceFoundationSealDecision(open, decision, open.revision);
		if (!applied.ok) throw new Error("seal refused");
		const receipt = recordGovernanceFoundationReceipt({
			admission: admission(),
			request: applied.request,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			now: clockAt(2_000),
		});
		if (!receipt.ok) throw new Error("receipt refused");
		const resolve = (caller: GovernanceFoundationRef, externalEpoch = EPOCH) =>
			resolveGovernanceFoundationRequest({
				externalEpoch,
				request: applied.request,
				ledger: receipt.ledger,
				caller,
				callerTenantId: TENANT,
				callerEligibility: "eligible",
				now: clockAt(DEADLINE + 1),
			});
		for (const caller of [OWEN, CAROL]) expect(resolve(caller).status).toBe("APPLIED");
		expect(resolve(BOB).status).toBe("UNKNOWN_REQUEST");
		expect(resolve(OWEN, "epoch-restored").status).toBe("UNAVAILABLE");
	});
});

describe("revoke classification, beneficiary and recovery", () => {
	const closure = (...entries: [string, string[]][]) =>
		entries.map(([role, effects]) => ({ role, effects }));
	const revokeEvidence = (
		request: GovernanceFoundationRequest,
		parties: readonly PartyFixture[],
		roleClosure: unknown,
		kind: "user" | "group" = "user",
		overrides: Record<string, unknown> = {},
	) =>
		evidence(request, parties, {
			target: { eligibility: "eligible", kind },
			revokedRole: { role: "viewer", policyRolePair: { ...PAIR }, closure: roleClosure },
			...overrides,
		});

	test("classification reads the complete inherited closure; mixed or inherited deny removes a deny", () => {
		expect(
			classifyGovernanceFoundationRevokedEffect("viewer", closure(["viewer", ["allow"]])),
		).toBe("allow_only");
		expect(
			classifyGovernanceFoundationRevokedEffect("viewer", closure(["viewer", ["allow", "deny"]])),
		).toBe("deny_removing");
		expect(
			classifyGovernanceFoundationRevokedEffect(
				"viewer",
				closure(["viewer", ["allow"]], ["base", ["allow"]], ["restricted", ["deny"]]),
			),
		).toBe("deny_removing");
		expect(classifyGovernanceFoundationRevokedEffect("viewer", closure(["viewer", []]))).toBe(
			"allow_only",
		);
	});

	test("an unprovable closure is never allow-only", () => {
		const sparse: unknown[] = [{ role: "viewer", effects: ["allow"] }];
		sparse.length = 2;
		for (const bad of [
			[],
			"allow",
			undefined,
			sparse,
			closure(["editor", ["allow"]]),
			closure(["viewer", ["allow"]], ["viewer", ["allow"]]),
			closure(["viewer", ["allow", "maybe"]]),
			[{ role: "viewer", effects: "allow" }],
			[{ role: "viewer", effects: ["allow"], complete: true }],
			Array.from({ length: 129 }, (_, i) => ({ role: i === 0 ? "viewer" : `r${i}`, effects: [] })),
			[{ role: "viewer", effects: Array.from({ length: 4097 }, () => "allow") }],
		])
			expect(classifyGovernanceFoundationRevokedEffect("viewer", bad)).toBeUndefined();
	});

	test("allow-only revoke: no beneficiary, but the exact target still cannot count", () => {
		const request = decide(decide(decide(create(revokePayload(BOB)), BOB), CAROL), DAVE);
		const decision = evaluateGovernanceFoundationSeal(
			request,
			revokeEvidence(
				request,
				[{ approver: BOB }, { approver: CAROL }, { approver: DAVE }],
				closure(["viewer", ["allow"]]),
			),
		);
		expect(decision).toMatchObject({ kind: "seal", counted: 2 });
		expect(decision.kind === "seal" && decision.countedApprovers).toEqual([CAROL, DAVE]);
		expect(governanceFoundationBeneficiary(request, "user", "allow_only")).toBeNull();
	});

	test("allow-only revoke of a GROUP target: its members stay independent", () => {
		const request = decide(decide(create(revokePayload(TEAM_X)), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				revokeEvidence(
					request,
					[
						{ approver: CAROL, groups: [TEAM_X] },
						{ approver: DAVE, groups: [TEAM_X] },
					],
					closure(["viewer", ["allow"]]),
					"group",
				),
			),
		).toMatchObject({ kind: "seal", counted: 2 });
	});

	test("deny-removing revoke (mixed role): target and nested group members are beneficiaries", () => {
		const user = decide(decide(create(revokePayload(BOB)), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				user,
				revokeEvidence(
					user,
					[{ approver: CAROL, groups: [TEAM_X] }, { approver: DAVE }],
					closure(["viewer", ["allow", "deny"]]),
				),
			),
		).toMatchObject({ kind: "seal", counted: 2 });
		const group = decide(decide(create(revokePayload(TEAM_X)), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				group,
				revokeEvidence(
					group,
					[
						{ approver: CAROL, groups: [TEAM_Y, TEAM_X] },
						{ approver: DAVE, groups: [TEAM_Y] },
					],
					closure(["viewer", ["allow"]], ["base", ["deny"]]),
					"group",
				),
			),
		).toMatchObject({ kind: "pending", counted: 1 });
		expect(
			evaluateGovernanceFoundationSeal(
				group,
				revokeEvidence(
					group,
					[{ approver: CAROL, closure: "unavailable" }, { approver: DAVE }],
					closure(["viewer", ["deny"]]),
					"group",
				),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
	});

	test("classification must be for this request's role and full pair, and only for revoke", () => {
		const request = decide(decide(create(revokePayload(BOB)), CAROL), DAVE);
		const parties = [{ approver: CAROL }, { approver: DAVE }];
		const UNAVAILABLE = { kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" };
		for (const revokedRole of [
			"unavailable",
			"allow_only",
			{ role: "editor", policyRolePair: PAIR, closure: closure(["editor", ["allow"]]) },
			{
				role: "viewer",
				policyRolePair: { ...PAIR, tenantRoleRevision: "tr-0" },
				closure: closure(["viewer", ["allow"]]),
			},
			{ role: "viewer", policyRolePair: PAIR, closure: [] },
			{
				role: "viewer",
				policyRolePair: PAIR,
				closure: closure(["viewer", ["allow"]]),
				classification: "allow_only",
			},
		])
			expect(
				evaluateGovernanceFoundationSeal(
					request,
					revokeEvidence(request, parties, [], "user", { revokedRole }),
				),
			).toEqual(UNAVAILABLE as never);
		const missing = revokeEvidence(
			request,
			parties,
			closure(["viewer", ["allow"]]),
		) as unknown as Record<string, unknown>;
		delete missing.revokedRole;
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				missing as unknown as GovernanceFoundationSealEvidence,
			),
		).toEqual(UNAVAILABLE as never);
		const grant = decide(decide(create(), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				grant,
				evidence(grant, [{ approver: CAROL }, { approver: DAVE }], {
					revokedRole: {
						role: "viewer",
						policyRolePair: PAIR,
						closure: closure(["viewer", ["allow"]]),
					},
				}),
			),
		).toEqual(UNAVAILABLE as never);
	});

	test("a caller-named beneficiary is not evidence", () => {
		const request = decide(decide(create(revokePayload(BOB)), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				revokeEvidence(
					request,
					[{ approver: CAROL }, { approver: DAVE }],
					closure(["viewer", ["allow"]]),
					"user",
					{
						beneficiary: null,
					},
				),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
	});

	test("grant and change targets are always beneficiaries", () => {
		for (const payload of [grantPayload(BOB), changePayload(BOB)]) {
			const request = decide(decide(create(payload), BOB), CAROL);
			expect(
				evaluateGovernanceFoundationSeal(
					request,
					evidence(request, [{ approver: BOB }, { approver: CAROL }]),
				),
			).toMatchObject({ kind: "pending", counted: 1 });
		}
	});

	test("recovery: only a counted current direct owner qualifies; an owner who is the deny target cannot", () => {
		// Owen owns the resource and counts for a deny-removing revoke of Bob: qualifies.
		const ofBob = decide(decide(create(revokePayload(BOB)), OWEN), CAROL);
		const bobDecision = evaluateGovernanceFoundationSeal(
			ofBob,
			revokeEvidence(
				ofBob,
				[{ approver: OWEN }, { approver: CAROL }],
				closure(["viewer", ["deny"]]),
			),
		);
		expect(bobDecision.kind).toBe("seal");
		expect(governanceFoundationRecoveryQualified(ofBob, bobDecision, OWEN)).toBe(true);
		expect(governanceFoundationRecoveryQualified(ofBob, bobDecision, DAVE)).toBe(false);
		expect(governanceFoundationRecoveryQualified({ ...ofBob }, bobDecision, OWEN)).toBe(false);
		// The owner is itself the deny target: never counted, so never qualifies.
		const ofOwner = decide(decide(decide(create(revokePayload(OWEN)), OWEN), CAROL), DAVE);
		const ownerDecision = evaluateGovernanceFoundationSeal(
			ofOwner,
			revokeEvidence(
				ofOwner,
				[{ approver: OWEN }, { approver: CAROL }, { approver: DAVE }],
				closure(["viewer", ["deny"]]),
			),
		);
		expect(ownerDecision).toMatchObject({ kind: "seal", counted: 2 });
		expect(governanceFoundationRecoveryQualified(ofOwner, ownerDecision, OWEN)).toBe(false);
		// The owner is in the denied group: a beneficiary, never counted, never qualifies.
		const ofGroup = decide(decide(decide(create(revokePayload(TEAM_X)), OWEN), CAROL), DAVE);
		const groupDecision = evaluateGovernanceFoundationSeal(
			ofGroup,
			revokeEvidence(
				ofGroup,
				[{ approver: OWEN, groups: [TEAM_X] }, { approver: CAROL }, { approver: DAVE }],
				closure(["viewer", ["deny"]]),
				"group",
			),
		);
		expect(groupDecision).toMatchObject({ kind: "seal", counted: 2 });
		expect(governanceFoundationRecoveryQualified(ofGroup, groupDecision, OWEN)).toBe(false);
		// Transfers never qualify; pending decisions never qualify.
		const transfer = decide(decide(create(transferPayload(BOB, OWEN)), OWEN), CAROL);
		const transferDecision = evaluateGovernanceFoundationSeal(
			transfer,
			evidence(transfer, [{ approver: OWEN }, { approver: CAROL }]),
		);
		expect(governanceFoundationRecoveryQualified(transfer, transferDecision, OWEN)).toBe(false);
		const pending = decide(create(revokePayload(BOB)), OWEN);
		const pendingDecision = evaluateGovernanceFoundationSeal(
			pending,
			revokeEvidence(pending, [{ approver: OWEN }], closure(["viewer", ["deny"]])),
		);
		expect(governanceFoundationRecoveryQualified(pending, pendingDecision, OWEN)).toBe(false);
	});
});

describe("v6 pair identity and decision witnesses", () => {
	test("every pair field is identity for every command; a threshold-only rise is not", () => {
		const fixtures: [string, () => GovernanceFoundationRequest][] = [
			["grant", () => decide(decide(create(grantPayload(BOB)), CAROL), DAVE)],
			["change", () => decide(decide(create(changePayload(BOB)), CAROL), DAVE)],
			["revoke", () => decide(decide(create(revokePayload(BOB)), CAROL), DAVE)],
			["sponsor transfer", () => decide(decide(create(transferPayload(BOB, OWEN)), OWEN), CAROL)],
			["owner transfer", () => decide(decide(createOwner({ threshold: 2 }), CAROL), DAVE)],
		];
		for (const [, build] of fixtures) {
			const request = build();
			const parties = request.decisions.map((record) => ({ approver: record.approver }));
			for (const field of [
				"policyRevision",
				"tenantRoleRevision",
				"governanceRuleId",
				"governanceRuleRevision",
			])
				expect(
					evaluateGovernanceFoundationSeal(
						request,
						evidence(request, parties, {
							policy: { pair: { ...PAIR, [field]: "changed" }, threshold: request.threshold },
						}),
					),
				).toEqual({ kind: "refuse", code: "POLICY_INCOMPATIBLE" });
			expect(
				evaluateGovernanceFoundationSeal(
					request,
					evidence(request, parties, { policy: { pair: PAIR, threshold: request.threshold + 1 } }),
				),
			).toMatchObject({ kind: "pending", required: Math.max(request.threshold + 1, 1) });
		}
	});

	test("decision records carry a principal digest and authority time, and need both", () => {
		const request = create();
		const record = (overrides: Record<string, unknown>) =>
			recordGovernanceFoundationDecision(request, {
				expectedRevision: 0,
				approver: CAROL,
				decision: "approve",
				payloadDigest: request.payloadDigest,
				policyRolePair: PAIR,
				principalClosure: [CAROL, TEAM_X, TEAM_Y],
				now: clockAt(700),
				...overrides,
			} as never);
		const recorded = record({});
		if (!recorded.ok) throw new Error("decision refused");
		const entry = recorded.request.decisions[0];
		expect(entry?.recordedAt).toBe(700);
		expect(entry?.principalDigest).toBe(
			governanceFoundationPrincipalDigest([CAROL, TEAM_Y, TEAM_X]),
		);
		expect(entry?.principalDigest).not.toBe(governanceFoundationPrincipalDigest([CAROL, TEAM_X]));
		const service = { type: "service", id: "bot" };
		expect(governanceFoundationPrincipalDigest([CAROL, TEAM_X, service])).toBe(
			governanceFoundationPrincipalDigest([CAROL, service, TEAM_X]),
		);
		// The approver position is significant: it is the subject, not just a member of the set.
		expect(governanceFoundationPrincipalDigest([CAROL, DAVE])).not.toBe(
			governanceFoundationPrincipalDigest([DAVE, CAROL]),
		);
		for (const overrides of [
			{ principalClosure: "unavailable" },
			{ principalClosure: [TEAM_X, CAROL] },
			{ principalClosure: [] },
			{ now: readGovernanceFoundationClock(undefined) },
			{ now: { ok: true, now: 1.5 } },
		])
			expect(record(overrides)).toEqual({ ok: false, reason: "unavailable" });
	});

	test("reconstructed consent row columns are exactly the schema's binding columns", () => {
		const consent = createOwner().ownerConsent;
		if (!consent) throw new Error("fixture");
		const row = Object.fromEntries(
			GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING.map((column) => [column, "x"]),
		);
		// Only the column set matters here; a value-level row is exercised in the consent tests.
		expect(reconstructGovernanceFoundationOwnerConsent({ ...row, extra: "x" })).toEqual({
			ok: false,
			reason: "malformed_row",
		});
		expect(GOVERNANCE_FOUNDATION_SCHEMA.governance_owner_consent.immutable).toEqual([
			...GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING,
		]);
	});
});

describe("R3: authority clock domain is persistable integral milliseconds", () => {
	const UNAVAILABLE_CLOCK = { ok: false, disposition: "unavailable", code: "CLOCK_UNAVAILABLE" };
	const outside = [
		1000.5,
		0.1,
		-1,
		-0.5,
		Number.MAX_SAFE_INTEGER + 1,
		2 ** 60,
		Number.POSITIVE_INFINITY,
		Number.NaN,
	];

	test("owner-consent creation refuses an unpersistable reading as CLOCK_UNAVAILABLE", () => {
		for (const value of outside) {
			// A reading built by hand (as an integration might pass through) ...
			expect(
				createOwnerResult({
					ownerAuthorization: ownerAuthorization({ now: { ok: true, now: value } }),
				}),
			).toEqual(UNAVAILABLE_CLOCK as never);
			// ... and the shared reader both refuse it; no request and no consent is created.
			expect(readGovernanceFoundationClock(() => value)).toEqual({
				ok: false,
				code: "CLOCK_UNAVAILABLE",
			});
			expect(
				createOwnerResult({
					ownerAuthorization: ownerAuthorization({
						now: readGovernanceFoundationClock(() => value),
					}),
				}),
			).toEqual(UNAVAILABLE_CLOCK as never);
		}
		expect(readGovernanceFoundationClock(() => 5, 4.5)).toEqual({
			ok: false,
			code: "CLOCK_UNAVAILABLE",
		});
	});

	test("integral boundaries create a consent that rehydrates unchanged and stays valid", () => {
		const cases: [number, number][] = [
			[0, 1],
			[1_000, DEADLINE],
			[Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER],
		];
		for (const [now, deadline] of cases) {
			const request = createOwner({
				deadline,
				ownerAuthorization: ownerAuthorization({ now: readGovernanceFoundationClock(() => now) }),
			});
			const consent = request.ownerConsent;
			if (!consent) throw new Error("fixture");
			expect(consent.createdAt).toBe(now);
			const rebuilt = reconstructGovernanceFoundationOwnerConsent({
				tenant_id: consent.tenantId,
				request_id: consent.requestId,
				payload_digest: consent.payloadDigest,
				resource_type: consent.resource.type,
				resource_id: consent.resource.id,
				resource_incarnation: consent.resource.incarnation,
				owner_type: consent.owner.type,
				owner_id: consent.owner.id,
				ownership_revision: consent.ownershipRevision,
				policy_revision: consent.policyRolePair.policyRevision,
				tenant_role_revision: consent.policyRolePair.tenantRoleRevision,
				governance_rule_id: consent.policyRolePair.governanceRuleId,
				governance_rule_revision: consent.policyRolePair.governanceRuleRevision,
				created_at: consent.createdAt,
				invalidation_reason: null,
			});
			if (!rebuilt.ok) throw new Error("reconstruction refused");
			expect(rebuilt.consent).toEqual(consent);
			expect(
				governanceFoundationConsentStanding({ ...request, ownerConsent: rebuilt.consent }),
			).toBe("valid");
		}
		// Reconstruction is NOT widened to accept fractions.
		expect(
			reconstructGovernanceFoundationOwnerConsent({
				...Object.fromEntries(GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING.map((c) => [c, "x"])),
				payload_digest: "a".repeat(64),
				created_at: 1000.5,
				invalidation_reason: null,
			}),
		).toEqual({ ok: false, reason: "malformed_row" });
	});

	test("decision, seal, receipt and resolve refuse a hand-built fractional reading", () => {
		const fractional = { ok: true, now: 1000.5 } as const;
		const open = create();
		expect(
			recordGovernanceFoundationDecision(open, {
				expectedRevision: 0,
				approver: CAROL,
				decision: "approve",
				payloadDigest: open.payloadDigest,
				policyRolePair: PAIR,
				principalClosure: [CAROL],
				now: fractional,
			}),
		).toEqual({ ok: false, reason: "unavailable" });
		const approved = decide(decide(create(), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				approved,
				evidence(approved, [{ approver: CAROL }, { approver: DAVE }], { now: fractional }),
			),
		).toEqual({ kind: "unavailable", code: "CLOCK_UNAVAILABLE" });
		const sealedRequest = sealed();
		expect(
			recordGovernanceFoundationReceipt({
				admission: admission(),
				request: sealedRequest,
				ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
				now: fractional,
			}),
		).toEqual({ ok: false, reason: "clock_unavailable" });
		const resolved = resolveGovernanceFoundationRequest({
			externalEpoch: EPOCH,
			request: sealedRequest,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			caller: ALICE,
			callerTenantId: TENANT,
			callerEligibility: "eligible",
			now: { ok: true, now: DEADLINE + 0.5 },
		});
		expect(resolved.status).toBe("UNAVAILABLE");
		expect(resolved.ledger).toBe(EMPTY_GOVERNANCE_FOUNDATION_LEDGER);
	});
});

describe("outcome ledger: UNIQUE(executionKey, attempt) without kind", () => {
	test("receipt and void compete for the same row; kind cannot distinguish attempts", () => {
		const receiptFirst = ledgerOf(row(0, "receipt"));
		const voidLoses = insertGovernanceFoundationOutcome(receiptFirst, row(0, "void"));
		expect(voidLoses.ok).toBe(false);
		if (voidLoses.ok) return;
		expect(voidLoses.reason).toBe("attempt_taken");
		expect("winner" in voidLoses && voidLoses.winner.kind).toBe("receipt");

		const voidFirst = ledgerOf(row(0, "void"));
		const receiptLoses = insertGovernanceFoundationOutcome(voidFirst, row(0, "receipt"));
		expect(receiptLoses.ok).toBe(false);
		if (receiptLoses.ok) return;
		expect(receiptLoses.reason).toBe("attempt_taken");
		expect("winner" in receiptLoses && receiptLoses.winner.kind).toBe("void");

		for (const kind of ["receipt", "void"] as const)
			expect(insertGovernanceFoundationOutcome(ledgerOf(row(0, kind)), row(0, kind)).ok).toBe(
				false,
			);
	});

	test("receipt-only uniqueness per execution key; voids may repeat across attempts", () => {
		const ledger = ledgerOf(row(0, "void"), row(1, "void"), row(2, "receipt"));
		expect(ledger.map((entry) => entry.kind)).toEqual(["void", "void", "receipt"]);
		const second = insertGovernanceFoundationOutcome(ledger, row(3, "receipt"));
		expect(!second.ok && second.reason).toBe("receipt_exists");
	});

	test("attempt n+1 only after a durable void at n", () => {
		expect(
			insertGovernanceFoundationOutcome(EMPTY_GOVERNANCE_FOUNDATION_LEDGER, row(1, "receipt")),
		).toEqual({
			ok: false,
			reason: "prior_attempt_not_void",
		});
		expect(insertGovernanceFoundationOutcome(ledgerOf(row(0, "receipt")), row(1, "void"))).toEqual({
			ok: false,
			reason: "prior_attempt_not_void",
		});
		expect(insertGovernanceFoundationOutcome(ledgerOf(row(0, "void")), row(2, "void"))).toEqual({
			ok: false,
			reason: "prior_attempt_not_void",
		});
		expect(insertGovernanceFoundationOutcome(ledgerOf(row(0, "void")), row(1, "receipt")).ok).toBe(
			true,
		);
	});

	test("keys are tenant-scoped and inserts never mutate the prior ledger", () => {
		const ledger = ledgerOf(row(0, "receipt"));
		const other = insertGovernanceFoundationOutcome(ledger, row(0, "receipt", { tenantId: "t2" }));
		expect(other.ok).toBe(true);
		expect(ledger).toHaveLength(1);
		expect(Object.isFrozen(ledger)).toBe(true);
	});

	test("malformed rows are refused", () => {
		for (const bad of [
			row(-1, "void"),
			row(0.5, "void"),
			row(GOVERNANCE_FOUNDATION_LIMITS.maxAttempt + 1, "void"),
			row(0, "pending" as never),
			row(0, "void", { payloadDigest: "x" }),
			row(0, "void", { executionKey: "" }),
			{ ...row(0, "void"), extra: 1 },
		])
			expect(insertGovernanceFoundationOutcome(EMPTY_GOVERNANCE_FOUNDATION_LEDGER, bad)).toEqual({
				ok: false,
				reason: "invalid",
			});
	});
});

describe("deadline, receipt and resolve", () => {
	const resolveAs = (
		request: GovernanceFoundationRequest | undefined,
		ledger: GovernanceFoundationOutcomeLedger,
		now: number,
		overrides: Record<string, unknown> = {},
	) =>
		resolveGovernanceFoundationRequest({
			externalEpoch: EPOCH,
			request,
			ledger,
			caller: ALICE,
			callerTenantId: TENANT,
			callerEligibility: "eligible",
			now: clockAt(now),
			...overrides,
		} as never);

	test("receipt only strictly before the deadline and only once sealed", () => {
		const request = sealed();
		const base = { admission: admission(), request, ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER };
		expect(recordGovernanceFoundationReceipt({ ...base, now: clockAt(DEADLINE) })).toEqual({
			ok: false,
			reason: "expired",
		});
		expect(
			recordGovernanceFoundationReceipt({
				...base,
				now: readGovernanceFoundationClock(() => Number.NaN),
			}),
		).toEqual({ ok: false, reason: "clock_unavailable" });
		expect(
			recordGovernanceFoundationReceipt({ ...base, request: create(), now: clockAt(1) }),
		).toEqual({
			ok: false,
			reason: "not_sealed",
		});
		const applied = recordGovernanceFoundationReceipt({ ...base, now: clockAt(DEADLINE - 1) });
		expect(applied.ok && applied.request.state).toBe("applied");
		expect(applied.ok && applied.ledger.map((entry) => entry.kind)).toEqual(["receipt"]);
	});

	test("before the deadline with no outcome, resolve writes nothing", () => {
		const request = sealed();
		const result = resolveAs(request, EMPTY_GOVERNANCE_FOUNDATION_LEDGER, DEADLINE - 1);
		expect(result.status).toBe("APPROVED");
		expect(result.ledger).toBe(EMPTY_GOVERNANCE_FOUNDATION_LEDGER);
	});

	test("expired resolve writes void, never a receipt, and the effect then loses", () => {
		const request = sealed();
		const resolved = resolveAs(request, EMPTY_GOVERNANCE_FOUNDATION_LEDGER, DEADLINE);
		expect(resolved.status).toBe("VOID");
		expect(resolved.ledger.map((entry) => [entry.kind, entry.attempt])).toEqual([["void", 0]]);
		expect(resolved.request?.state).toBe("void");
		// A still-running effect cannot record over the void, even with a stale early clock.
		expect(
			recordGovernanceFoundationReceipt({
				admission: admission(),
				request,
				ledger: resolved.ledger,
				now: clockAt(1),
			}),
		).toEqual({ ok: false, reason: "lost_to_existing_outcome" });
		// Resolving again re-reads the void and writes nothing more.
		const again = resolveAs(request, resolved.ledger, DEADLINE + 5);
		expect(again.status).toBe("VOID");
		expect(again.ledger).toBe(resolved.ledger);
	});

	test("an expired open request is voided too; terminal unsealed states are not", () => {
		const open = decide(create(), CAROL);
		expect(resolveAs(open, EMPTY_GOVERNANCE_FOUNDATION_LEDGER, DEADLINE).status).toBe("VOID");
		const cancelled = cancelGovernanceFoundationRequest(open, {
			expectedRevision: open.revision,
			caller: ALICE,
		});
		if (!cancelled.ok) throw new Error("cancel refused");
		const result = resolveAs(cancelled.request, EMPTY_GOVERNANCE_FOUNDATION_LEDGER, DEADLINE);
		expect(result.status).toBe("REFUSED");
		expect(result.ledger).toHaveLength(0);
	});

	test("a receipt that won is replayed after the deadline; the void loses", () => {
		const request = sealed();
		const receipt = recordGovernanceFoundationReceipt({
			admission: admission(),
			request,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			now: clockAt(1_000),
		});
		if (!receipt.ok) throw new Error("receipt refused");
		// The resolver read the pre-receipt request but the ledger already holds the receipt.
		const result = resolveAs(request, receipt.ledger, DEADLINE + 1);
		expect(result.status).toBe("APPLIED");
		expect(result.ledger).toBe(receipt.ledger);
	});

	test("an outcome with a different digest is never treated as this request's", () => {
		const request = sealed();
		const foreign = ledgerOf(row(0, "receipt"));
		expect(resolveAs(request, foreign, DEADLINE + 1).status).toBe("UNAVAILABLE");
	});

	test("resolve requires a readable clock when it might write", () => {
		const request = sealed();
		expect(
			resolveAs(request, EMPTY_GOVERNANCE_FOUNDATION_LEDGER, 0, {
				now: readGovernanceFoundationClock(() => {
					throw new Error("clock");
				}),
			}).status,
		).toBe("UNAVAILABLE");
	});
});

describe("restore admission precedes outcome lookup and replay", () => {
	test("pending or mismatched epoch is unavailable even when a receipt exists", () => {
		const request = sealed();
		const receipt = recordGovernanceFoundationReceipt({
			admission: admission(),
			request,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			now: clockAt(1_000),
		});
		if (!receipt.ok) throw new Error("receipt refused");
		for (const externalEpoch of [undefined, "", "pending-restore", "epoch-0"]) {
			const result = resolveGovernanceFoundationRequest({
				externalEpoch,
				request,
				ledger: receipt.ledger,
				caller: ALICE,
				callerTenantId: TENANT,
				callerEligibility: "eligible",
				now: clockAt(DEADLINE + 1),
			});
			expect(result.status).toBe("UNAVAILABLE");
			expect(result.ledger).toBe(receipt.ledger);
			expect(result.request).toBe(request);
		}
	});

	test("lookup requires a module-issued admission for the request's tenant and epoch", () => {
		const request = sealed();
		const ledger = ledgerOf(row(0, "void", { payloadDigest: request.payloadDigest }));
		expect(lookupGovernanceFoundationOutcome(admission(), request, ledger).ok).toBe(true);
		for (const forged of [
			{ tenantId: TENANT, epoch: EPOCH },
			admission("t2"),
			admission(TENANT, "epoch-2"),
		])
			expect(lookupGovernanceFoundationOutcome(forged, request, ledger)).toEqual({
				ok: false,
				code: "RESTORE_ADMISSION_PENDING",
			});
		expect(
			recordGovernanceFoundationReceipt({
				admission: { tenantId: TENANT, epoch: EPOCH },
				request,
				ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
				now: clockAt(1),
			}),
		).toEqual({ ok: false, reason: "restore_admission_pending" });
	});
});

describe("public privacy mapping", () => {
	test("statuses are exactly the closed set", () => {
		expect([...GOVERNANCE_FOUNDATION_PUBLIC_STATUSES]).toEqual([
			"PENDING",
			"APPROVED",
			"REJECTED",
			"APPLIED",
			"VOID",
			"REFUSED",
			"UNAVAILABLE",
			"UNKNOWN_REQUEST",
		]);
	});

	test("outsiders, ineligible callers and other tenants get UNKNOWN_REQUEST like a missing request", () => {
		const request = sealed();
		const resolve = (caller: unknown, overrides: Record<string, unknown> = {}) =>
			resolveGovernanceFoundationRequest({
				externalEpoch: EPOCH,
				request,
				ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
				caller,
				callerTenantId: TENANT,
				callerEligibility: "eligible",
				now: clockAt(DEADLINE + 1),
				...overrides,
			} as never);
		const missing = resolveGovernanceFoundationRequest({
			externalEpoch: EPOCH,
			request: undefined,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			caller: ALICE,
			callerTenantId: TENANT,
			callerEligibility: "eligible",
			now: clockAt(1),
		});
		expect(missing.status).toBe("UNKNOWN_REQUEST");
		for (const [caller, overrides] of [
			[BOB, {}],
			[team("teamX"), {}],
			[ALICE, { callerEligibility: "ineligible" }],
			[ALICE, { callerTenantId: "t2", externalEpoch: EPOCH }],
			[{ type: "user" }, {}],
		] as const) {
			const result = resolve(caller, overrides);
			expect(result.status).toBe("UNKNOWN_REQUEST");
			expect(result.ledger).toBe(EMPTY_GOVERNANCE_FOUNDATION_LEDGER);
		}
	});

	test("requester and approver of record may resolve; it never re-executes", () => {
		const request = sealed();
		for (const caller of [ALICE, CAROL]) {
			const result = resolveGovernanceFoundationRequest({
				externalEpoch: EPOCH,
				request,
				ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
				caller,
				callerTenantId: TENANT,
				callerEligibility: "eligible",
				now: clockAt(DEADLINE + 1),
			});
			expect(result.status).toBe("VOID");
			expect(result.ledger.every((entry) => entry.kind === "void")).toBe(true);
		}
	});

	test("public status maps internal states without detail", () => {
		const request = create();
		expect(governanceFoundationPublicStatus(request, "requester", "eligible")).toBe("PENDING");
		expect(governanceFoundationPublicStatus(request, "outsider", "eligible")).toBe(
			"UNKNOWN_REQUEST",
		);
		expect(governanceFoundationPublicStatus(undefined, "requester", "unavailable")).toBe(
			"UNAVAILABLE",
		);
		expect(governanceFoundationPublicStatus(request, "requester", "unavailable")).toBe(
			"UNAVAILABLE",
		);
		for (const state of ["sealed", "applied", "void", "rejected", "cancelled", "refused"] as const)
			expect(GOVERNANCE_FOUNDATION_PUBLIC_STATUSES).toContain(
				governanceFoundationPublicStatus({ ...request, state }, "requester", "eligible"),
			);
	});
});

describe("clock readings", () => {
	test("missing, throwing, non-finite or regressing readings are unavailable", () => {
		const unavailable = { ok: false, code: "CLOCK_UNAVAILABLE" } as const;
		expect(readGovernanceFoundationClock(undefined)).toEqual(unavailable);
		expect(readGovernanceFoundationClock(() => "1")).toEqual(unavailable);
		expect(readGovernanceFoundationClock(() => Number.POSITIVE_INFINITY)).toEqual(unavailable);
		expect(
			readGovernanceFoundationClock(() => {
				throw new Error("clock");
			}),
		).toEqual(unavailable);
		expect(readGovernanceFoundationClock(() => 5, 6)).toEqual(unavailable);
		expect(readGovernanceFoundationClock(() => 6, 6)).toEqual({ ok: true, now: 6 });
	});
});

describe("schema specification", () => {
	type Schema = Record<GovernanceFoundationTableName, GovernanceFoundationTableSpec>;
	const clone = (): Schema => structuredClone(GOVERNANCE_FOUNDATION_SCHEMA) as Schema;

	test("the shipped specification satisfies every structural rule", () => {
		expect(validateGovernanceFoundationSchema(GOVERNANCE_FOUNDATION_SCHEMA)).toEqual([]);
	});

	test("each required constraint is detected when broken", () => {
		const mutations: [(schema: Schema) => void, string][] = [
			[
				(schema) => {
					(schema.governance_outcome.unique[0] as unknown as { columns: string[] }).columns.push(
						"kind",
					);
				},
				"governance_outcome: missing (execution_key, attempt) uniqueness",
			],
			[
				(schema) => {
					(schema.governance_outcome as unknown as { unique: unknown[] }).unique.splice(1, 1);
				},
				"governance_outcome: missing partial receipt uniqueness by execution key",
			],
			[
				(schema) => {
					const consent = schema.governance_owner_consent;
					(consent.immutable as string[]).splice(
						consent.immutable.indexOf("ownership_revision"),
						1,
					);
				},
				"governance_owner_consent: missing immutable binding ownership_revision",
			],
			[
				(schema) => {
					(schema.governance_owner_consent.columns as string[]).push("note");
				},
				"governance_owner_consent: every column must be immutable or write-once",
			],
			[
				(schema) => {
					(schema.governance_owner_consent.columns as string[]).push("approver_id");
					(schema.governance_owner_consent.immutable as string[]).push("approver_id");
				},
				"governance_owner_consent: consent is not an approval or acceptance",
			],
			[
				(schema) => {
					(schema.governance_approval as unknown as { unique: unknown[] }).unique = [];
				},
				"governance_approval: missing (request, approver) uniqueness",
			],
			[
				(schema) => {
					(schema.governance_approval.columns as string[]).push("approver_session");
				},
				"governance_approval: stores more than request facts",
			],
			[
				(schema) => {
					(schema.governance_request as unknown as { primaryKey: string[] }).primaryKey = [
						"request_id",
					];
				},
				"governance_request: primary key not tenant-scoped",
			],
		];
		for (const [mutate, violation] of mutations) {
			const schema = clone();
			mutate(schema);
			expect(validateGovernanceFoundationSchema(schema)).toContain(violation);
		}
	});
});

describe("lifecycle execution key, reacquisition, malformed current and consent", () => {
	const parties = [{ approver: CAROL }, { approver: DAVE }];
	const fields = (executionKey: string, requestId = "r1") => ({
		tenantId: TENANT,
		requestId,
		executionKey,
		requester: ALICE,
		payload: grantPayload(),
		policyRolePair: PAIR,
		threshold: 2,
		deadline: DEADLINE,
		restoreEpoch: EPOCH,
	});

	test("an execution key is a separate domain from the request id", () => {
		const key = governanceFoundationExecutionKey(TENANT, "r1");
		expect(key).toMatch(/^govx\.[0-9a-f]{64}$/);
		const direct = (idempotencyKey: string) =>
			captureSharingCommand({
				kind: "issueInvitation",
				resource: { type: "project", id: "p1" },
				recipient: { type: "email", email: "owner@example.com" },
				role: "viewer",
				expiresAt: new Date(1_700_000_000_000),
				idempotencyKey,
			});
		expect(direct(key)).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		expect(direct(key.slice(5)).ok).toBe(true);
		expect(direct("plain-key").ok).toBe(true);
		expect(direct("govx.legacy").ok).toBe(true);
		expect(key).not.toBe("r1");
		expect(governanceFoundationExecutionKey("a", "b/c")).not.toBe(
			governanceFoundationExecutionKey("a/b", "c"),
		);
		expect(createGovernanceFoundationRequest(fields("r1"))).toEqual({
			ok: false,
			disposition: "invalid_request",
		});
		const created = createGovernanceFoundationRequest(fields(key));
		expect(created.ok && created.request.execution).toEqual({ executionKey: key, attempt: 0 });
		expect(
			insertGovernanceFoundationOutcome(
				EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
				row(0, "void", { executionKey: "r1", requestId: "r1" }),
			),
		).toEqual({ ok: false, reason: "invalid" });
		const open = create();
		const collided = { ...open, execution: { executionKey: open.requestId, attempt: 0 } };
		expect(evaluateGovernanceFoundationSeal(collided, evidence(collided, []))).toEqual({
			kind: "refuse",
			code: "INVALID_REQUEST",
		} as never);
	});

	test("reacquisition confirms the sealed attempt and does not allocate another", () => {
		const request = sealed();
		const decision = reacquireGovernanceFoundationSealedAttempt(
			request,
			evidence(request, parties),
		);
		expect(decision.kind).toBe("seal");
		const confirmed = applyGovernanceFoundationReacquisition(request, decision, request.revision);
		if (!confirmed.ok) throw new Error("reacquisition refused");
		expect(confirmed.request).toBe(request);
		expect(confirmed.request.execution).toEqual({ executionKey: "ek1", attempt: 0 });
		expect(confirmed.request.revision).toBe(request.revision);
		expect(applyGovernanceFoundationReacquisition(request, decision, request.revision + 1)).toEqual(
			{ ok: false, reason: "revision_conflict" },
		);
		expect(
			cancelGovernanceFoundationRequest(confirmed.request, {
				expectedRevision: confirmed.request.revision,
				caller: ALICE,
			}),
		).toEqual({ ok: false, reason: "not_open" });
		const open = decide(decide(create(), CAROL), DAVE);
		expect(reacquireGovernanceFoundationSealedAttempt(open, evidence(open, parties))).toEqual({
			kind: "unavailable",
			code: "TRANSACTION_CONFLICT",
		});
	});

	test("missing or wrong resource identity is a terminal refusal", () => {
		const request = decide(decide(create(), CAROL), DAVE);
		const prior = structuredClone(request.payload.prior);
		const refuse = { kind: "refuse", code: "INVALID_REQUEST" };
		for (const current of [
			{ prior },
			{ incarnation: "inc-1" },
			{ incarnation: "", prior },
			{ type: "folder", id: "p1", incarnation: "inc-1", prior },
			{ id: "other", incarnation: "inc-1", prior },
			[],
			null,
		])
			expect(
				evaluateGovernanceFoundationSeal(request, evidence(request, parties, { current })),
			).toEqual(refuse as never);
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, parties, {
					current: { incarnation: "inc-1", prior: { kind: "absent", extra: 1 } },
				}),
			),
		).toEqual({ kind: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
		expect(
			evaluateGovernanceFoundationSeal(
				request,
				evidence(request, parties, {
					current: { type: "project", id: "p1", incarnation: "inc-1", prior },
				}),
			).kind,
		).toBe("seal");
	});

	test("the attempt clock does not move backwards and may stay equal", () => {
		const request = decide(create(), CAROL);
		const again = (now: number, approver: GovernanceFoundationRef) =>
			recordGovernanceFoundationDecision(request, {
				expectedRevision: request.revision,
				approver,
				decision: "approve",
				payloadDigest: request.payloadDigest,
				policyRolePair: PAIR,
				principalClosure: [approver],
				now: clockAt(now),
			});
		expect(again(599, DAVE)).toEqual({ ok: false, reason: "unavailable" });
		expect(again(600, DAVE).ok).toBe(true);
		const approved = decide(decide(create(), CAROL), DAVE);
		expect(
			evaluateGovernanceFoundationSeal(
				approved,
				evidence(approved, parties, { now: clockAt(599) }),
			),
		).toEqual({ kind: "unavailable", code: "CLOCK_UNAVAILABLE" });
		expect(
			evaluateGovernanceFoundationSeal(approved, evidence(approved, parties, { now: clockAt(600) }))
				.kind,
		).toBe("seal");
		const sealedRequest = sealed();
		expect(
			recordGovernanceFoundationReceipt({
				admission: admission(),
				request: sealedRequest,
				ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
				now: clockAt(599),
			}),
		).toEqual({ ok: false, reason: "clock_unavailable" });
		const early = resolveGovernanceFoundationRequest({
			externalEpoch: EPOCH,
			request: sealedRequest,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			caller: ALICE,
			callerTenantId: TENANT,
			callerEligibility: "eligible",
			now: clockAt(599),
		});
		expect(early.status).toBe("UNAVAILABLE");
		expect(early.ledger).toHaveLength(0);
		const atObservation = resolveGovernanceFoundationRequest({
			externalEpoch: EPOCH,
			request: sealedRequest,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			caller: ALICE,
			callerTenantId: TENANT,
			callerEligibility: "eligible",
			now: clockAt(600),
		});
		expect(atObservation.status).toBe("APPROVED");
		expect(atObservation.ledger).toBe(EMPTY_GOVERNANCE_FOUNDATION_LEDGER);
	});

	test("a consent mismatch stamps the marker and a later invalidation does not refresh it", () => {
		const open = decide(decide(createOwner({ threshold: 2 }), CAROL), DAVE);
		if (open.payload.command !== "transferOwnership" || open.ownerConsent === null)
			throw new Error("fixture");
		const tampered = {
			...open,
			payload: Object.freeze({ ...open.payload, target: CAROL }),
		};
		const decision = evaluateGovernanceFoundationSeal(tampered, evidence(tampered, parties));
		expect(decision).toEqual({ kind: "refuse", code: "OWNER_CONSENT_MISMATCH" } as never);
		const applied = applyGovernanceFoundationSealDecision(tampered, decision, tampered.revision);
		if (!applied.ok) throw new Error("refusal not applied");
		expect(applied.request.state).toBe("refused");
		expect(applied.request.refusal).toBe("OWNER_CONSENT_MISMATCH");
		expect(applied.request.ownerConsent?.invalidationReason).toBe("OWNER_CONSENT_MISMATCH");
		expect(applied.request.ownerConsent?.payloadDigest).toBe(open.ownerConsent.payloadDigest);
		expect(invalidateGovernanceFoundationOwnerConsent(applied.request, "EXPIRED")).toEqual({
			status: "already_invalidated",
			reason: "OWNER_CONSENT_MISMATCH",
		});
	});

	test("resolve replays a matching receipt and does not void over a foreign row", () => {
		const request = sealed();
		const foreign = ledgerOf(
			row(0, "receipt", { requestId: "other", payloadDigest: request.payloadDigest }),
		);
		const hidden = resolveGovernanceFoundationRequest({
			externalEpoch: EPOCH,
			request,
			ledger: foreign,
			caller: ALICE,
			callerTenantId: TENANT,
			callerEligibility: "eligible",
			now: clockAt(DEADLINE + 1),
		});
		expect(hidden.status).toBe("UNAVAILABLE");
		expect(hidden.ledger).toBe(foreign);
		const receipt = recordGovernanceFoundationReceipt({
			admission: admission(),
			request,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			now: clockAt(1_000),
		});
		if (!receipt.ok) throw new Error("receipt refused");
		const replay = resolveGovernanceFoundationRequest({
			externalEpoch: EPOCH,
			request,
			ledger: receipt.ledger,
			caller: ALICE,
			callerTenantId: TENANT,
			callerEligibility: "eligible",
			now: clockAt(1),
		});
		expect(replay.status).toBe("APPLIED");
		expect(replay.ledger).toBe(receipt.ledger);
		const collided = { ...request, execution: { executionKey: request.requestId, attempt: 0 } };
		expect(
			recordGovernanceFoundationReceipt({
				admission: admission(),
				request: collided,
				ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
				now: clockAt(1_000),
			}),
		).toEqual({ ok: false, reason: "invalid" });
		const unresolved = resolveGovernanceFoundationRequest({
			externalEpoch: EPOCH,
			request: collided,
			ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
			caller: ALICE,
			callerTenantId: TENANT,
			callerEligibility: "eligible",
			now: clockAt(DEADLINE + 1),
		});
		expect(unresolved.status).toBe("UNAVAILABLE");
		expect(unresolved.ledger).toHaveLength(0);
	});
});

describe("decision admission standing", () => {
	test("a qualified approver below quorum is admitted and a refused guard is not", () => {
		const request = decide(create(), CAROL);
		const ev = evidence(request, [{ approver: CAROL }]);
		expect(governanceFoundationDecisionAdmission(request, ev, CAROL)).toBe("qualified");
		expect(evaluateGovernanceFoundationSeal(request, ev)).toMatchObject({
			kind: "pending",
			counted: 1,
		});
		const refused = evidence(request, [
			{ approver: CAROL, guards: { "management.members": "NOT_GRANTED" } },
		]);
		expect(governanceFoundationDecisionAdmission(request, refused, CAROL)).toBe("unqualified");
		expect(evaluateGovernanceFoundationSeal(request, refused)).toMatchObject({
			kind: "pending",
			counted: 0,
		});
	});

	test("a qualified rejection is admitted below quorum", () => {
		const request = decide(create(), EVE, "reject");
		const ev = evidence(request, [{ approver: EVE }]);
		expect(governanceFoundationDecisionAdmission(request, ev, EVE)).toBe("qualified");
		expect(evaluateGovernanceFoundationSeal(request, ev)).toEqual({ kind: "reject" });
	});

	test("sponsor guards admit the owner and approver guards admit an independent party", () => {
		const sponsor = decide(create(transferPayload(BOB, OWEN)), OWEN);
		expect(
			governanceFoundationDecisionAdmission(sponsor, evidence(sponsor, [{ approver: OWEN }]), OWEN),
		).toBe("qualified");
		expect(
			governanceFoundationDecisionAdmission(
				sponsor,
				evidence(sponsor, [{ approver: OWEN, rawGuards: { "management.ownership": "ALLOWED" } }]),
				OWEN,
			),
		).toBe("unavailable");
		const extra = decide(create(transferPayload(BOB, OWEN)), CAROL);
		expect(
			governanceFoundationDecisionAdmission(extra, evidence(extra, [{ approver: CAROL }]), CAROL),
		).toBe("qualified");
	});

	test("group benefit and directional revoke follow seal standing", () => {
		const allow = decide(create(revokePayload(BOB)), BOB);
		const allowEvidence = evidence(allow, [{ approver: BOB }], {
			target: { eligibility: "eligible", kind: "user" },
			revokedRole: {
				role: "viewer",
				policyRolePair: { ...PAIR },
				closure: [{ role: "viewer", effects: ["allow"] }],
			},
		});
		expect(governanceFoundationDecisionAdmission(allow, allowEvidence, BOB)).toBe("unqualified");
		const deny = decide(create(revokePayload(TEAM_X)), CAROL);
		const member = evidence(deny, [{ approver: CAROL, groups: [TEAM_X] }], {
			target: { eligibility: "eligible", kind: "group" },
			revokedRole: {
				role: "viewer",
				policyRolePair: { ...PAIR },
				closure: [
					{ role: "viewer", effects: ["allow"] },
					{ role: "base", effects: ["deny"] },
				],
			},
		});
		expect(governanceFoundationDecisionAdmission(deny, member, CAROL)).toBe("unqualified");
		const independent = evidence(deny, [{ approver: CAROL, groups: [TEAM_Y] }], {
			target: { eligibility: "eligible", kind: "group" },
			revokedRole: {
				role: "viewer",
				policyRolePair: { ...PAIR },
				closure: [{ role: "viewer", effects: ["deny"] }],
			},
		});
		expect(governanceFoundationDecisionAdmission(deny, independent, CAROL)).toBe("qualified");
	});

	test("a consenter is not admitted by a guess and a missing party fails closed", () => {
		const request = decide(createOwner(), CAROL);
		const ev = evidence(request, [{ approver: CAROL }]);
		expect(governanceFoundationDecisionAdmission(request, ev, CAROL)).toBe("qualified");
		expect(governanceFoundationDecisionAdmission(request, ev, OWEN)).toBe("unavailable");
		expect(governanceFoundationDecisionAdmission(request, evidence(request, []), CAROL)).toBe(
			"unavailable",
		);
	});

	test("a qualified decider is unqualified when the incarnation is absent or stale", () => {
		const request = decide(create(), CAROL);
		const stale = evidence(request, [{ approver: CAROL }], {
			current: { incarnation: "inc-other", prior: { kind: "absent" } },
		});
		const absent = evidence(request, [{ approver: CAROL }], {
			current: "absent",
		});
		expect(governanceFoundationDecisionAdmission(request, stale, CAROL)).toBe("unqualified");
		expect(governanceFoundationDecisionAdmission(request, absent, CAROL)).toBe("unqualified");
	});
});
