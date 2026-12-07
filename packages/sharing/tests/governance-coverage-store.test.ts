import { expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import { governanceFoundationPayloadDigest } from "../src/governance-foundation-capture.js";
import {
	admitGovernanceFoundationRestore,
	applyGovernanceFoundationSealDecision,
	createGovernanceFoundationRequest,
	EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
	evaluateGovernanceFoundationSeal,
	governanceFoundationConsentStanding,
	governanceFoundationRequiredGuards,
	readGovernanceFoundationClock,
	recordGovernanceFoundationDecision,
	recordGovernanceFoundationReceipt,
	resolveGovernanceFoundationRequest,
	type GovernanceFoundationRequest,
	type GovernanceFoundationSealEvidence,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationOutcome,
	type GovernanceFoundationRef,
	type GovernanceFoundationRequestState,
} from "../src/governance-foundation-types.js";
import { governanceBindFlatSessionProof } from "../src/governance-inheritance-proof.js";
import {
	governanceFoundationApprovalInsert,
	governanceFoundationConsentInsert,
	governanceFoundationOutcomeInsert,
	governanceFoundationRequestInsert,
	governanceMembershipWitnessId,
	rehydrateGovernanceFoundationRequest,
} from "../src/governance-rehydrate.js";
import {
	createGovernanceFactAuthority,
	type GovernanceFactSourceQuery,
} from "../src/governance-session-facts.js";
import {
	captureGovernanceRule,
	createGovernanceSqlSession,
	type GovernanceSqlPort,
} from "../src/governance-store-session.js";
import {
	createGovernanceRequestId,
	createGovernedSharing,
	type GovernanceAttachment,
	type GovernanceCommand,
	type GovernanceRuleSnapshot,
} from "../src/governance.js";
/**
 * SQL session compare-and-swap, rule capture, and foundation rehydration.
 * The port records only successful writes. One façade run commits the port or restores it.
 */
import { TEST_GOVERNANCE_LISTING } from "./governance-listing-fixture.js";

const modeledPolicy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
const modeledAuthority = createGovernanceFactAuthority({ identity: "absent", resource: "absent" });
if (modeledAuthority === "unavailable") throw new Error("fact authority");
const absentFacts = modeledAuthority;

function modeledFactSources(query: GovernanceFactSourceQuery) {
	const boundRoles: string[] = [];
	if (query.command === "transferOwnership") boundRoles.push("project_owner");
	for (const sharingRole of query.sharingRoles) {
		const policyRole = sharingRole === "viewer" ? "project_viewer" : undefined;
		if (policyRole === undefined) return "unavailable" as const;
		boundRoles.push(policyRole);
	}
	if (boundRoles.length === 0) return "unavailable" as const;
	return {
		policy: modeledPolicy,
		authority: absentFacts,
		managementPermission: "project:manage",
		boundRoles,
	};
}

const TENANT = "t1";
const PAIR = {
	policyRevision: "p7",
	tenantRoleRevision: "tr-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "g3",
};
const DEADLINE = 10_000;
const EPOCH = "epoch-1";
const ALICE: GovernanceFoundationRef = { type: "user", id: "alice" };
const CAROL: GovernanceFoundationRef = { type: "user", id: "carol" };
const DAVE: GovernanceFoundationRef = { type: "user", id: "dave" };
const OWEN: GovernanceFoundationRef = { type: "user", id: "owen" };
const BOB: GovernanceFoundationRef = { type: "user", id: "bob" };
const RULE: GovernanceRuleSnapshot = {
	policyRevision: "policy-1",
	tenantRoleRevision: "roles-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

function resource() {
	return { type: "project", id: "p1", incarnation: "inc-1" };
}

function grantPayload() {
	return {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "grantRole" as const,
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		role: "editor",
		expiresAt: null,
		prior: { kind: "absent" as const },
	};
}

function transferPayload() {
	return {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "transferOwnership" as const,
		tenantId: TENANT,
		resource: resource(),
		target: { ...BOB },
		formerOwner: { mode: "role" as const, role: "editor" },
		prior: { kind: "ownership" as const, owner: { ...OWEN }, ownershipRevision: "or-1" },
	};
}

const clockAt = (now: number) => readGovernanceFoundationClock(() => now);

function create(requestId = "r1", payload: unknown = grantPayload()): GovernanceFoundationRequest {
	const result = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId,
		executionKey: `ek-${requestId}`,
		requester: { ...ALICE },
		payload,
		policyRolePair: { ...PAIR },
		threshold: 2,
		deadline: DEADLINE,
		restoreEpoch: EPOCH,
	});
	if (!result.ok) throw new Error(`fixture request refused: ${result.disposition}`);
	return result.request;
}

function createOwner(): GovernanceFoundationRequest {
	const result = createGovernanceFoundationRequest({
		tenantId: TENANT,
		requestId: "r-owner",
		executionKey: "ek-owner",
		requester: { ...OWEN },
		payload: transferPayload(),
		policyRolePair: { ...PAIR },
		threshold: 0,
		deadline: DEADLINE,
		restoreEpoch: EPOCH,
		ownerAuthorization: {
			now: clockAt(500),
			eligibility: "eligible",
			guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
		},
	});
	if (!result.ok) throw new Error(`fixture owner request refused: ${result.disposition}`);
	return result.request;
}

function decide(
	request: GovernanceFoundationRequest,
	approver: GovernanceFoundationRef,
): GovernanceFoundationRequest {
	const result = recordGovernanceFoundationDecision(request, {
		expectedRevision: request.revision,
		approver: { ...approver },
		decision: "approve",
		payloadDigest: request.payloadDigest,
		policyRolePair: { ...PAIR },
		principalClosure: [{ ...approver }],
		now: clockAt(600),
	});
	if (!result.ok) throw new Error(`fixture decision refused: ${result.reason}`);
	return result.request;
}

function sealGrant(request: GovernanceFoundationRequest): GovernanceFoundationRequest {
	const names = governanceFoundationRequiredGuards(request.payload.command, "approver") ?? [];
	const guards: Record<string, string> = {};
	for (const name of names) guards[name] = "ALLOWED";
	const decision = evaluateGovernanceFoundationSeal(request, {
		now: clockAt(1_000),
		policy: { pair: { ...PAIR }, threshold: request.threshold },
		current: { incarnation: "inc-1", prior: structuredClone(request.payload.prior) },
		target: { eligibility: "eligible", kind: "user" },
		parties: request.decisions.map((item) => ({
			approver: { type: item.approver.type, id: item.approver.id },
			closure: [{ type: item.approver.type, id: item.approver.id }],
			eligibility: "eligible" as const,
			guards: { ...guards },
		})),
	});
	if (decision.kind !== "seal") throw new Error(`fixture did not seal: ${decision.kind}`);
	const applied = applyGovernanceFoundationSealDecision(request, decision, request.revision);
	if (!applied.ok) throw new Error(`fixture seal refused: ${applied.reason}`);
	return applied.request;
}

function approvalKey(approver: GovernanceFoundationRef) {
	return `${approver.type}\0${approver.id}`;
}

function executionOf(request: GovernanceFoundationRequest) {
	if (!request.execution) throw new Error("execution missing");
	return request.execution;
}

function outcomeFor(
	request: GovernanceFoundationRequest,
	kind: "receipt" | "void",
): GovernanceFoundationOutcome {
	return {
		tenantId: request.tenantId,
		executionKey: executionOf(request).executionKey,
		attempt: 0,
		kind,
		requestId: request.requestId,
		payloadDigest: request.payloadDigest,
	};
}

interface Held {
	request: GovernanceFoundationRequest;
	ledger: GovernanceFoundationOutcome[];
	cas: number;
	approvalKeys: Set<string>;
	outcomeKeys: Set<string>;
	hasConsent: boolean;
}

function modelPort() {
	const rows = new Map<string, Held>();
	const transitions: { to: GovernanceFoundationRequestState; cas: number }[] = [];
	const calls = { insertRequest: 0, approval: 0, consent: 0, outcome: 0, transition: 0, guards: 0 };
	const controls = {
		load: "ok" as "ok" | "unreadable",
		insert: "ok" as "ok" | "conflict",
		approval: "ok" as "ok" | "conflict" | "unavailable" | "duplicate",
		consent: "ok" as "ok" | "conflict" | "duplicate",
		outcome: "ok" as "ok" | "unavailable" | "duplicate",
		failTransitionAt: 0,
		skipPresentLoads: 0,
		tamperDigest: false,
		guardResource: undefined as string | undefined,
		rule: RULE as GovernanceRuleSnapshot | "clear" | "unavailable",
		now: 1_000,
		epoch: EPOCH as string | "pending" | "unavailable",
		eligibility: "eligible" as "eligible" | "ineligible" | "unavailable",
		closure: [{ type: "user", id: "carol" }] as readonly GovernanceFoundationRef[] | "unavailable",
		evidence: "unavailable" as GovernanceFoundationSealEvidence | "unavailable",
		effect: "applied" as "applied" | "unavailable" | "conflict",
	};
	let transitionCount = 0;
	const port: GovernanceSqlPort = {
		now: async () => controls.now,
		restoreEpoch: async () => controls.epoch,
		governingRule: async (_tenantId, resourceId) => {
			controls.guardResource = resourceId;
			return controls.rule;
		},
		callerEligibility: async () => controls.eligibility,
		callerClosure: async () => controls.closure,
		ownerTransferGuards: async (resourceId) => {
			calls.guards += 1;
			controls.guardResource = resourceId;
			return {
				eligibility: "eligible" as const,
				guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
			};
		},
		load: async (requestId) => {
			if (controls.load === "unreadable") return { status: "unreadable" as const };
			const row = rows.get(requestId);
			if (!row) return { status: "absent" as const };
			if (controls.skipPresentLoads > 0) {
				controls.skipPresentLoads -= 1;
				return { status: "absent" as const };
			}
			return { status: "present" as const, ...row, ledger: row.ledger };
		},
		insertRequest: async (request) => {
			calls.insertRequest += 1;
			if (controls.insert !== "ok") return controls.insert;
			const stored = controls.tamperDigest
				? { ...request, payloadDigest: "cd".repeat(32) }
				: request;
			rows.set(request.requestId, {
				request: stored,
				ledger: [],
				cas: 0,
				approvalKeys: new Set(),
				outcomeKeys: new Set(),
				hasConsent: false,
			});
			return "ok";
		},
		insertApproval: async (request, decision) => {
			calls.approval += 1;
			const row = rows.get(request.requestId);
			if (!row) return "conflict";
			const key = approvalKey(decision.approver);
			const mode = controls.approval;
			controls.approval = "ok";
			if (mode === "conflict" || mode === "unavailable") return mode;
			if (mode === "duplicate" || row.approvalKeys.has(key)) {
				row.approvalKeys.add(key);
				row.request = request;
				return "duplicate";
			}
			row.approvalKeys.add(key);
			row.request = request;
			return "ok";
		},
		insertConsent: async (request) => {
			calls.consent += 1;
			const row = rows.get(request.requestId);
			if (!row) return "conflict";
			const mode = controls.consent;
			controls.consent = "ok";
			if (mode === "conflict") return "conflict";
			if (mode === "duplicate" || row.hasConsent) {
				row.hasConsent = true;
				return "duplicate";
			}
			row.hasConsent = true;
			return "ok";
		},
		transition: async (input) => {
			calls.transition += 1;
			transitionCount += 1;
			const row = rows.get(input.request.requestId);
			if (!row || row.cas !== input.expectedCas) return "conflict";
			if (controls.failTransitionAt === transitionCount) return "conflict";
			transitions.push({ to: input.to, cas: input.expectedCas });
			row.cas += 1;
			row.request =
				input.to === input.request.state ? input.request : { ...input.request, state: input.to };
			return "ok";
		},
		insertOutcome: async (outcome) => {
			calls.outcome += 1;
			const row = rows.get(outcome.requestId);
			if (!row) return "conflict";
			const key = `${outcome.attempt}\0${outcome.kind}`;
			const mode = controls.outcome;
			controls.outcome = "ok";
			if (mode === "unavailable") return "unavailable";
			if (mode === "duplicate" || row.outcomeKeys.has(key)) {
				row.outcomeKeys.add(key);
				return "duplicate";
			}
			row.outcomeKeys.add(key);
			row.ledger.push(outcome);
			return "ok";
		},
		sealEvidence: async () => controls.evidence,
		commitEffect: async () => controls.effect,
		factSources: async (query) => modeledFactSources(query),
	};
	return {
		port,
		rows,
		transitions,
		calls,
		controls,
		session: createGovernanceSqlSession(port),
		plant(request: GovernanceFoundationRequest) {
			rows.set(request.requestId, {
				request,
				ledger: [],
				cas: 0,
				approvalKeys: new Set(request.decisions.map((item) => approvalKey(item.approver))),
				outcomeKeys: new Set(),
				hasConsent: request.ownerConsent !== null,
			});
		},
	};
}

test("a captured rule keeps its threshold and anything else is unreadable", () => {
	expect(captureGovernanceRule("clear")).toBe("clear");
	expect(captureGovernanceRule("unavailable")).toBe("unavailable");
	expect(captureGovernanceRule(null)).toBe("unavailable");
	expect(captureGovernanceRule("clearance")).toBe("unavailable");
	expect(captureGovernanceRule(1)).toBe("unavailable");
	const captured = captureGovernanceRule({ ...RULE, extra: true });
	expect(captured).toEqual(RULE);
	if (captured === "clear" || captured === "unavailable") throw new Error("rule was dropped");
	expect(Object.isFrozen(captured)).toBe(true);
	expect(captureGovernanceRule({ ...RULE, threshold: 0 })).toMatchObject({ threshold: 0 });
	expect(captureGovernanceRule({ ...RULE, threshold: 16 })).toMatchObject({ threshold: 16 });
	for (const threshold of [-1, 1.5, 17, "1"]) {
		expect(captureGovernanceRule({ ...RULE, threshold })).toBe("unavailable");
	}
	expect(captureGovernanceRule({ ...RULE, policyRevision: "" })).toBe("unavailable");
	expect(captureGovernanceRule({ ...RULE, governanceRuleId: "a".repeat(129) })).toBe("unavailable");
	const { governanceRuleRevision: _revision, ...missing } = RULE;
	expect(captureGovernanceRule(missing)).toBe("unavailable");
});

test("guards stay unavailable until a rule names the resource, and session calls are delegated", async () => {
	const box = modelPort();
	expect(await box.session.ownerTransferGuards()).toBe("unavailable");
	expect(box.controls.guardResource).toBeUndefined();
	expect(box.calls.guards).toBe(0);
	expect(await box.session.governingRule(TENANT, "project-a", "grantRole")).toEqual(RULE);
	expect(await box.session.ownerTransferGuards()).toEqual({
		eligibility: "eligible",
		guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
	});
	expect(box.controls.guardResource).toBe("project-a");
	expect(box.calls.guards).toBe(1);
	box.controls.rule = { ...RULE, threshold: 17 };
	expect(await box.session.governingRule(TENANT, "project-b", "revokeMember")).toBe("unavailable");
	expect(box.controls.guardResource).toBe("project-b");
	expect(await box.session.now()).toBe(1_000);
	expect(await box.session.restoreEpoch()).toBe(EPOCH);
	expect(await box.session.callerEligibility()).toBe("eligible");
	expect(await box.session.callerClosure()).toEqual([{ type: "user", id: "carol" }]);
	const evidence: GovernanceFoundationSealEvidence = {
		now: clockAt(1_000),
		policy: "unavailable",
		current: "unavailable",
		target: "unavailable",
		parties: [],
	};
	box.controls.evidence = evidence;
	const open = create("req-delegate");
	expect(await box.session.sealEvidence(open)).toBe(evidence);
	expect(await box.session.commitEffect(open, [])).toBe("applied");
	box.plant(open);
	expect(await box.session.load(open.requestId)).toEqual({ request: open, ledger: [] });
	expect(await box.session.load("missing")).toBe("absent");
	box.controls.load = "unreadable";
	expect(await box.session.load(open.requestId)).toBe("unreadable");
});

test("compare-and-swap stores each legal step and refuses a sealed request that jumps backward", async () => {
	const box = modelPort();
	const steps: [GovernanceFoundationRequestState, GovernanceFoundationRequestState][] = [
		["open", "sealed"],
		["open", "cancelled"],
		["open", "rejected"],
		["open", "refused"],
		["open", "void"],
		["sealed", "applied"],
		["sealed", "void"],
		["sealed", "refused"],
	];
	for (const [from, to] of steps) {
		box.transitions.splice(0, box.transitions.length);
		const open = create(`req-${from}-${to}`);
		const planted = from === "open" ? open : { ...open, state: from };
		box.plant(planted);
		expect(await box.session.save({ ...open, state: to }, [])).toBe("ok");
		expect(box.transitions).toEqual([{ to, cas: 0 }]);
		expect(box.rows.get(open.requestId)?.cas).toBe(1);
		expect(box.rows.get(open.requestId)?.request.state).toBe(to);
	}
	box.transitions.splice(0, box.transitions.length);
	const open = create("req-applied");
	box.plant(open);
	const receipt = outcomeFor({ ...open, state: "applied" }, "receipt");
	const applied = { ...open, state: "applied" as const };
	expect(await box.session.save(applied, [receipt])).toBe("ok");
	expect(box.transitions).toEqual([
		{ to: "sealed", cas: 0 },
		{ to: "applied", cas: 1 },
	]);
	expect(box.rows.get(open.requestId)?.cas).toBe(2);
	expect(box.rows.get(open.requestId)?.request.state).toBe("applied");
	expect(box.rows.get(open.requestId)?.ledger).toEqual([receipt]);
	const outcomeCalls = box.calls.outcome;
	const approvalCalls = box.calls.approval;
	expect(await box.session.save(applied, [receipt])).toBe("ok");
	expect(box.transitions).toHaveLength(2);
	expect(box.calls.outcome).toBe(outcomeCalls);
	expect(box.calls.approval).toBe(approvalCalls);
	box.transitions.splice(0, box.transitions.length);
	const sealed = { ...create("req-back"), state: "sealed" as const };
	box.plant(sealed);
	expect(await box.session.save({ ...sealed, state: "cancelled" }, [])).toBe("conflict");
	expect(await box.session.save({ ...sealed, state: "rejected" }, [])).toBe("ok");
	expect(box.transitions).toEqual([{ to: "rejected", cas: 0 }]);
	expect(box.rows.get(sealed.requestId)?.request.state).toBe("rejected");
	expect(box.rows.get(sealed.requestId)?.cas).toBe(1);
});

test("a lost second step, a duplicate row, and an early port failure leave the earlier write", async () => {
	const lost = modelPort();
	const open = create("req-lost");
	lost.plant(open);
	lost.controls.failTransitionAt = 2;
	expect(await lost.session.save({ ...open, state: "applied" }, [])).toBe("conflict");
	expect(lost.transitions).toEqual([{ to: "sealed", cas: 0 }]);
	expect(lost.rows.get(open.requestId)?.request.state).toBe("sealed");
	expect(lost.rows.get(open.requestId)?.cas).toBe(1);

	const duplicate = modelPort();
	const approved = decide(create("req-dup"), CAROL);
	duplicate.plant(create("req-dup"));
	duplicate.controls.approval = "duplicate";
	expect(await duplicate.session.save(approved, [])).toBe("ok");
	expect(duplicate.rows.get(approved.requestId)?.approvalKeys.has(approvalKey(CAROL))).toBe(true);
	expect(duplicate.rows.get(approved.requestId)?.request.decisions).toHaveLength(1);
	const approvalCalls = duplicate.calls.approval;
	expect(await duplicate.session.save(approved, [])).toBe("ok");
	expect(duplicate.calls.approval).toBe(approvalCalls);

	const owner = createOwner();
	const consent = modelPort();
	consent.plant(owner);
	const planted = consent.rows.get(owner.requestId);
	if (!planted) throw new Error("owner row missing");
	planted.hasConsent = false;
	consent.controls.consent = "duplicate";
	expect(await consent.session.save(owner, [])).toBe("ok");
	expect(consent.rows.get(owner.requestId)?.hasConsent).toBe(true);

	const outcome = modelPort();
	const voided = create("req-outcome");
	outcome.plant(voided);
	const voidRow = outcomeFor(voided, "void");
	outcome.controls.outcome = "duplicate";
	expect(await outcome.session.save({ ...voided, state: "void" }, [voidRow])).toBe("ok");
	expect(outcome.rows.get(voided.requestId)?.outcomeKeys.has("0\0void")).toBe(true);
	expect(outcome.transitions.map((step) => step.to)).toEqual(["void"]);

	const stuck = modelPort();
	const stuckRequest = create("req-stuck");
	stuck.plant(stuckRequest);
	stuck.controls.outcome = "unavailable";
	expect(
		await stuck.session.save({ ...stuckRequest, state: "void" }, [
			outcomeFor(stuckRequest, "void"),
		]),
	).toBe("unavailable");
	expect(stuck.transitions.map((step) => step.to)).toEqual(["void"]);
	expect(stuck.rows.get(stuckRequest.requestId)?.ledger).toEqual([]);

	const approval = modelPort();
	approval.plant(create("req-approval"));
	approval.controls.approval = "conflict";
	expect(await approval.session.save(decide(create("req-approval"), CAROL), [])).toBe("conflict");
	expect(approval.transitions).toEqual([]);
	expect(approval.rows.get("req-approval")?.request.decisions).toEqual([]);

	const blockedConsent = modelPort();
	blockedConsent.plant(owner);
	const ownerRow = blockedConsent.rows.get(owner.requestId);
	if (!ownerRow) throw new Error("owner row missing");
	ownerRow.hasConsent = false;
	blockedConsent.controls.consent = "conflict";
	expect(await blockedConsent.session.save(owner, [])).toBe("conflict");
	expect(blockedConsent.transitions).toEqual([]);
	expect(blockedConsent.rows.get(owner.requestId)?.hasConsent).toBe(false);
});

test("a digest, insert, or reload failure does not pretend the request was saved", async () => {
	const digest = modelPort();
	const open = create("req-digest");
	digest.plant({ ...open, payloadDigest: "ab".repeat(32) });
	expect(await digest.session.save(open, [])).toBe("conflict");
	expect(digest.calls.insertRequest).toBe(0);
	expect(digest.rows.get(open.requestId)?.request.payloadDigest).toBe("ab".repeat(32));

	const unreadable = modelPort();
	unreadable.controls.load = "unreadable";
	expect(await unreadable.session.save(create("req-unreadable"), [])).toBe("unavailable");
	expect(unreadable.calls.insertRequest).toBe(0);
	expect(unreadable.rows.size).toBe(0);

	const conflict = modelPort();
	conflict.controls.insert = "conflict";
	expect(await conflict.session.save(create("req-insert"), [])).toBe("conflict");
	expect(conflict.rows.size).toBe(0);

	const reload = modelPort();
	reload.controls.skipPresentLoads = 1;
	expect(await reload.session.save(create("req-reload"), [])).toBe("unavailable");
	expect(reload.calls.insertRequest).toBe(1);
	expect(reload.rows.has("req-reload")).toBe(true);

	const tamper = modelPort();
	tamper.controls.tamperDigest = true;
	expect(await tamper.session.save(create("req-tamper"), [])).toBe("conflict");
	expect(tamper.rows.get("req-tamper")?.request.payloadDigest).toBe("cd".repeat(32));
});

function requestRow(request: GovernanceFoundationRequest) {
	const inserted = governanceFoundationRequestInsert(request);
	if (!inserted) throw new Error("request row missing");
	return {
		...inserted,
		status: request.state,
		refusal_code: request.refusal,
		cas_revision: request.revision,
	};
}

function approvalRows(request: GovernanceFoundationRequest) {
	return request.decisions.map((decision) => ({
		...governanceFoundationApprovalInsert(decision),
		recorded_at: decision.recordedAt,
	}));
}

function storedOutcome(
	request: GovernanceFoundationRequest,
	attempt: number,
	kind: "receipt" | "void",
) {
	return governanceFoundationOutcomeInsert({
		tenantId: request.tenantId,
		executionKey: executionOf(request).executionKey,
		attempt,
		kind,
		requestId: request.requestId,
		payloadDigest: request.payloadDigest,
	});
}

function bundle(
	request: GovernanceFoundationRequest,
	consent: unknown | null = null,
	outcomes: readonly unknown[] = [],
	patch: Record<string, unknown> = {},
) {
	return {
		request: { ...requestRow(request), ...patch },
		approvals: approvalRows(request),
		consent,
		outcomes,
	};
}

function expectMalformed(input: {
	request: unknown;
	approvals: readonly unknown[];
	consent: unknown | null;
	outcomes: readonly unknown[];
}) {
	expect(rehydrateGovernanceFoundationRequest(input)).toEqual({
		ok: false,
		reason: "malformed_row",
	});
}

test("a stored request rehydrates and resolves, and malformed rows are not repaired", () => {
	const open = decide(create("r-open"), CAROL);
	const opened = rehydrateGovernanceFoundationRequest(bundle(open));
	if (!opened.ok) throw new Error("open rehydrate failed");
	expect(opened.request.tenantId).toBe(open.tenantId);
	expect(opened.request.state).toBe("open");
	expect(opened.request.payloadDigest).toBe(open.payloadDigest);
	expect(opened.request.decisions).toHaveLength(1);
	expect(opened.request.decisions[0]?.approver).toEqual(CAROL);
	expect(governanceFoundationPayloadDigest(opened.request.payload)).toBe(open.payloadDigest);
	const pending = resolveGovernanceFoundationRequest({
		externalEpoch: EPOCH,
		request: opened.request,
		ledger: opened.ledger,
		caller: ALICE,
		callerTenantId: TENANT,
		callerEligibility: "eligible",
		now: clockAt(1_000),
	});
	expect(pending.status).toBe("PENDING");
	expect(pending.request).toBe(opened.request);
	expect(pending.ledger).toEqual([]);

	const admitted = admitGovernanceFoundationRestore({ tenantId: TENANT, externalEpoch: EPOCH });
	if (!admitted.ok) throw new Error("admission refused");
	const sealed = sealGrant(decide(decide(create("r-applied"), CAROL), DAVE));
	const receipt = recordGovernanceFoundationReceipt({
		admission: admitted.admission,
		request: sealed,
		ledger: EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
		now: clockAt(1_000),
	});
	if (!receipt.ok) throw new Error(`receipt refused: ${receipt.reason}`);
	const applied = rehydrateGovernanceFoundationRequest(
		bundle(
			receipt.request,
			null,
			receipt.ledger.map((outcome) => governanceFoundationOutcomeInsert(outcome)),
		),
	);
	if (!applied.ok) throw new Error("applied rehydrate failed");
	expect(applied.request.state).toBe("applied");
	expect(applied.ledger.map((row) => row.kind)).toEqual(["receipt"]);
	const again = resolveGovernanceFoundationRequest({
		externalEpoch: EPOCH,
		request: applied.request,
		ledger: applied.ledger,
		caller: ALICE,
		callerTenantId: TENANT,
		callerEligibility: "eligible",
		now: clockAt(1_000),
	});
	expect(again.status).toBe("APPLIED");
	expect(again.request).toBe(applied.request);
	expect(again.ledger).toHaveLength(1);

	const owner = createOwner();
	if (!owner.ownerConsent) throw new Error("consent missing");
	const consentInsert = governanceFoundationConsentInsert(owner);
	if (!consentInsert) throw new Error("consent insert missing");
	expect(consentInsert.owner_id).toBe(OWEN.id);
	const withConsent = rehydrateGovernanceFoundationRequest(
		bundle(owner, {
			...consentInsert,
			created_at: owner.ownerConsent.createdAt,
			invalidation_reason: null,
		}),
	);
	if (!withConsent.ok) throw new Error("consent rehydrate failed");
	expect(governanceFoundationConsentStanding(withConsent.request)).toBe("valid");
	expect(withConsent.request.ownerConsent?.owner).toEqual(OWEN);
	expect(withConsent.request.ownerConsent?.invalidationReason).toBeNull();
	const noConsent = rehydrateGovernanceFoundationRequest(bundle(create("r-none")));
	if (!noConsent.ok) throw new Error("absent consent was rejected");
	expect(noConsent.request.ownerConsent).toBeNull();
	const omitted = rehydrateGovernanceFoundationRequest({
		...bundle(create("r-undef")),
		consent: undefined,
	});
	if (!omitted.ok) throw new Error("omitted consent was rejected");
	expect(omitted.request.ownerConsent).toBeNull();

	const wide = decide(create("r-wide"), CAROL);
	const widened = rehydrateGovernanceFoundationRequest({
		...bundle(wide, null, [], {
			threshold: BigInt(wide.threshold),
			cas_revision: BigInt(wide.revision),
			deadline: String(wide.deadline),
		}),
		approvals: approvalRows(wide).map((row) => ({ ...row, recorded_at: String(row.recorded_at) })),
	});
	if (!widened.ok) throw new Error("wide rehydrate failed");
	expect(widened.request.threshold).toBe(wide.threshold);
	expect(widened.request.revision).toBe(wide.revision);
	expect(widened.request.deadline).toBe(wide.deadline);
	expect(widened.request.decisions[0]?.recordedAt).toBe(600);
	expect(widened.request.execution?.attempt).toBe(0);

	const counted = create("r-count");
	const earlierVoid = rehydrateGovernanceFoundationRequest(
		bundle({ ...counted, state: "applied" }, null, [
			storedOutcome(counted, 0, "void"),
			{ ...storedOutcome(counted, 1, "receipt"), attempt: BigInt(1) },
		]),
	);
	if (!earlierVoid.ok) throw new Error("earlier void was rejected");
	expect(earlierVoid.request.execution?.attempt).toBe(1);
	const laterVoid = rehydrateGovernanceFoundationRequest(
		bundle({ ...counted, state: "void" }, null, [
			storedOutcome(counted, 0, "receipt"),
			storedOutcome(counted, 1, "void"),
		]),
	);
	if (!laterVoid.ok) throw new Error("later void was rejected");
	expect(laterVoid.request.execution?.attempt).toBe(1);
	const numericAttempt = rehydrateGovernanceFoundationRequest(
		bundle({ ...counted, state: "applied" }, null, [
			{ ...storedOutcome(counted, 0, "receipt"), attempt: "0" },
		]),
	);
	if (!numericAttempt.ok) throw new Error("numeric attempt was rejected");
	expect(numericAttempt.request.execution?.attempt).toBe(0);
	const refused = rehydrateGovernanceFoundationRequest(
		bundle({ ...create("r-refused"), state: "refused", refusal: "NOT_GRANTED" }),
	);
	if (!refused.ok) throw new Error("refused rehydrate failed");
	expect(refused.request.refusal).toBe("NOT_GRANTED");
	expect(refused.request.state).toBe("refused");

	expect(
		governanceFoundationRequestInsert({ ...create("r-empty"), execution: null }),
	).toBeUndefined();
	expect(governanceFoundationConsentInsert(create("r-grant"))).toBeUndefined();
	const decision = open.decisions[0];
	if (!decision) throw new Error("approval missing");
	const approval = governanceFoundationApprovalInsert(decision);
	expect(approval.tenant_id).toBe(TENANT);
	expect(approval.approver_id).toBe(CAROL.id);
	expect(approval.decision).toBe("approve");
	const witness = governanceMembershipWitnessId({ type: "user", id: "viewer" });
	expect(witness).toBe(governanceMembershipWitnessId({ id: "viewer", type: "user" }));
	expect(witness).toMatch(/^[0-9a-f]{64}$/);
	expect(witness).not.toBe(governanceMembershipWitnessId({ type: "user", id: "carol" }));

	const good = bundle(open);
	const flipped = `${open.payloadDigest.slice(0, 63)}${open.payloadDigest.endsWith("0") ? "1" : "0"}`;
	expectMalformed({ ...good, request: null });
	expectMalformed({ ...good, approvals: null as unknown as readonly unknown[] });
	expectMalformed({ ...good, outcomes: null as unknown as readonly unknown[] });
	expectMalformed({ ...good, request: { ...good.request, payload_json: "{" } });
	expectMalformed({ ...good, request: { ...good.request, payload_digest: flipped } });
	expectMalformed({ ...good, request: { ...good.request, command: "revokeMember" } });
	expectMalformed({ ...good, request: { ...good.request, resource_id: "other" } });
	expectMalformed({
		...good,
		request: { ...good.request, prior_witness_json: JSON.stringify({ kind: "membership" }) },
	});
	expectMalformed({ ...good, approvals: [...good.approvals, ...good.approvals] });
	expectMalformed({
		...good,
		outcomes: [storedOutcome(open, 0, "receipt"), storedOutcome(open, 0, "receipt")],
	});
	expectMalformed(
		bundle({ ...open, state: "applied" }, null, [
			storedOutcome(open, 0, "void"),
			storedOutcome(open, 0, "receipt"),
		]),
	);
	expectMalformed(bundle({ ...open, state: "applied" }));
	expectMalformed(bundle(open, null, [storedOutcome(open, 0, "void")]));
	expectMalformed(bundle({ ...open, state: "void" }, null, [storedOutcome(open, 0, "receipt")]));
	expectMalformed(bundle({ ...open, state: "refused", refusal: null }));
	expectMalformed(bundle({ ...open, refusal: "NOT_GRANTED" }));
	expectMalformed({ ...good, request: { ...good.request, status: "holding" } });
	expectMalformed({ ...good, request: { ...good.request, threshold: -1 } });
	expectMalformed({ ...good, request: { ...good.request, deadline: "01" } });
	expectMalformed({ ...good, request: { ...good.request, cas_revision: 1.5 } });
	expectMalformed(bundle(owner, { ...consentInsert, created_at: owner.ownerConsent.createdAt }));
	expectMalformed(
		bundle(owner, {
			...consentInsert,
			created_at: owner.ownerConsent.createdAt,
			invalidation_reason: "NOPE",
		}),
	);
});

test("a modelled transaction stores grant, approval, and receipt, and rolls an effect conflict back", async () => {
	const workspace = "workspace-a";
	const owner = { type: "user", id: "owner" } as const;
	const carol = { type: "user", id: "carol" } as const;
	const viewer = { type: "user", id: "viewer" } as const;
	const now = 1_000_000;
	const box = modelPort();
	box.controls.now = now;
	box.controls.rule = RULE;
	let actor: { type: string; id: string } = owner;
	let effectCalls = 0;
	box.port.callerClosure = async () => [{ type: actor.type, id: actor.id }];
	box.port.commitEffect = async () => {
		effectCalls += 1;
		return box.controls.effect;
	};
	box.port.sealEvidence = async (request) => {
		if (request.state === "open") governanceBindFlatSessionProof(request);
		const names = governanceFoundationRequiredGuards(request.payload.command, "approver") ?? [];
		const guards: Record<string, string> = {};
		for (const name of names) guards[name] = "ALLOWED";
		return {
			now: clockAt(now),
			policy: {
				pair: {
					policyRevision: RULE.policyRevision,
					tenantRoleRevision: RULE.tenantRoleRevision,
					governanceRuleId: RULE.governanceRuleId,
					governanceRuleRevision: RULE.governanceRuleRevision,
				},
				threshold: request.threshold,
			},
			current: { incarnation: "inc-1", prior: structuredClone(request.payload.prior) },
			target: { eligibility: "eligible", kind: "user" },
			parties: request.decisions.map((decision) => ({
				approver: { type: decision.approver.type, id: decision.approver.id },
				closure: [{ type: decision.approver.type, id: decision.approver.id }],
				eligibility: "eligible" as const,
				guards: { ...guards },
			})),
		};
	};
	const attachment: GovernanceAttachment = {
		binding: { executor: {}, identity: {} },
		gate: { beforeMutation: () => "required" },
		requestTtlMs: 60_000,
		async run(context, work) {
			actor = { type: context.actor.type, id: context.actor.id };
			const saved = {
				rows: structuredClone(box.rows),
				transitions: box.transitions.map((step) => ({ ...step })),
			};
			const restore = () => {
				box.rows.clear();
				for (const [id, row] of saved.rows) box.rows.set(id, row);
				box.transitions.splice(0, box.transitions.length, ...saved.transitions);
			};
			try {
				const outcome = await work(createGovernanceSqlSession(box.port));
				if (!outcome.commit) restore();
				return outcome.result;
			} catch (error) {
				restore();
				throw error;
			}
		},
	};
	const ownerSharing = createGovernedSharing(
		{ tenantId: workspace, actor: owner },
		attachment,
		undefined,
		TEST_GOVERNANCE_LISTING,
	);
	const carolSharing = createGovernedSharing(
		{ tenantId: workspace, actor: carol },
		attachment,
		undefined,
		TEST_GOVERNANCE_LISTING,
	);
	const grant = (requestId: string): GovernanceCommand => ({
		kind: "grantRole",
		requestId,
		resource: { type: "project", id: "project-a", incarnation: "inc-1" },
		target: { ...viewer },
		role: "viewer",
		expiresAt: null,
		prior: { kind: "absent" },
	});
	const first = createGovernanceRequestId({ tenantId: workspace, actor: owner });
	const second = createGovernanceRequestId({ tenantId: workspace, actor: owner });
	expect(await ownerSharing.request(grant(first))).toEqual({ status: "PENDING" });
	expect(box.rows.get(first)?.request.state).toBe("open");
	expect(box.rows.get(first)?.cas).toBe(0);
	expect(await carolSharing.approve(first)).toEqual({ status: "PENDING" });
	expect(box.rows.get(first)?.request.state).toBe("open");
	expect(box.rows.get(first)?.request.decisions).toHaveLength(1);
	expect(box.transitions).toEqual([]);
	expect(await ownerSharing.apply(first)).toEqual({ status: "APPLIED" });
	const appliedRow = box.rows.get(first);
	if (!appliedRow?.request.execution) throw new Error("applied request missing");
	expect(appliedRow.request.state).toBe("applied");
	expect(appliedRow.request.revision).toBe(3);
	expect(appliedRow.cas).toBe(2);
	expect(box.transitions).toEqual([
		{ to: "sealed", cas: 0 },
		{ to: "applied", cas: 1 },
	]);
	expect(appliedRow.ledger).toEqual([
		{
			tenantId: workspace,
			executionKey: appliedRow.request.execution.executionKey,
			attempt: 0,
			kind: "receipt",
			requestId: first,
			payloadDigest: appliedRow.request.payloadDigest,
		},
	]);
	expect(effectCalls).toBe(1);
	expect(await ownerSharing.apply(first)).toEqual({ status: "APPLIED" });
	expect(effectCalls).toBe(1);
	expect(box.rows.get(first)?.ledger).toHaveLength(1);

	box.controls.effect = "conflict";
	expect(await ownerSharing.request(grant(second))).toEqual({ status: "PENDING" });
	expect(await carolSharing.approve(second)).toEqual({ status: "PENDING" });
	expect(await ownerSharing.apply(second)).toEqual({ status: "UNAVAILABLE" });
	expect(effectCalls).toBe(2);
	expect(box.rows.get(second)?.request.state).toBe("open");
	expect(box.rows.get(second)?.request.decisions).toHaveLength(1);
	expect(box.rows.get(second)?.ledger).toEqual([]);
	expect(box.rows.get(second)?.cas).toBe(0);
	expect(box.transitions).toHaveLength(2);
	expect(box.rows.get(first)?.request.state).toBe("applied");
});

test("a mismatched resource type does not read facts or insert", async () => {
	const box = modelPort();
	const seen: string[] = [];
	let facts = 0;
	box.port.governingRule = async (_tenantId, _resourceId, _command, resourceType) => {
		seen.push(resourceType ?? "");
		return resourceType === "project" ? RULE : "unavailable";
	};
	const readFacts = box.port.factSources;
	box.port.factSources = async (query) => {
		facts += 1;
		return readFacts(query);
	};
	const workspace = "workspace-a";
	const owner = { type: "user", id: "owner" } as const;
	const attachment: GovernanceAttachment = {
		binding: { executor: {}, identity: {} },
		gate: { beforeMutation: () => "required" },
		requestTtlMs: 60_000,
		async run(_context, work) {
			const outcome = await work(createGovernanceSqlSession(box.port));
			return outcome.result;
		},
	};
	const sharing = createGovernedSharing(
		{ tenantId: workspace, actor: owner },
		attachment,
		undefined,
		TEST_GOVERNANCE_LISTING,
	);
	const mismatched = createGovernanceRequestId({ tenantId: workspace, actor: owner });
	const matched = createGovernanceRequestId({ tenantId: workspace, actor: owner });
	const command = (requestId: string, type: string): GovernanceCommand => ({
		kind: "grantRole",
		requestId,
		resource: { type, id: "project-a", incarnation: "inc-1" },
		target: { type: "user", id: "viewer" },
		role: "viewer",
		expiresAt: null,
		prior: { kind: "absent" },
	});
	expect(await sharing.request(command(mismatched, "document"))).toEqual({ status: "UNAVAILABLE" });
	expect(seen).toEqual(["document"]);
	expect(facts).toBe(0);
	expect(box.calls.insertRequest).toBe(0);
	expect(box.rows.has(mismatched)).toBe(false);
	expect(await sharing.request(command(matched, "project"))).toEqual({ status: "PENDING" });
	expect(seen).toEqual(["document", "project"]);
	expect(facts).toBe(1);
	expect(box.calls.insertRequest).toBe(1);
	expect(box.rows.get(matched)?.request.payload.resource.type).toBe("project");
});

test("SQL sessions forward the optional locked terminal witness", async () => {
	const box = modelPort();
	const request = create("req-terminal-witness");
	const session = createGovernanceSqlSession({
		...box.port,
		terminalEvidence: async (candidate) => {
			expect(candidate).toBe(request);
			return "unavailable";
		},
	});
	expect(await session.terminalEvidence?.(request)).toBe("unavailable");
});

test("changed policy pairs terminate before unavailable role fact gates for open and sealed requests", async () => {
	for (const state of ["open", "sealed"] as const) {
		const box = modelPort();
		const id = createGovernanceRequestId({ tenantId: TENANT, actor: ALICE });
		const request = { ...create(id), state };
		box.plant(request);
		box.port.terminalEvidence = async () => ({
			now: clockAt(1_000),
			policy: { pair: { ...PAIR, tenantRoleRevision: "removed-role" }, threshold: 2 },
			current: { incarnation: "inc-1", prior: request.payload.prior },
			target: "unavailable",
			parties: [],
		});
		let factReads = 0;
		box.port.factSources = async () => {
			factReads += 1;
			return "unavailable";
		};
		// Exercise the wrapper while setting the subsequent role proof to unavailable.
		await box.port.factSources({
			tenantId: TENANT,
			resourceType: "project",
			resourceId: "p1",
			command: "grantRole",
			sharingRoles: ["removed"],
		});
		factReads = 0;
		const attachment: GovernanceAttachment = {
			binding: { executor: {}, identity: {} },
			gate: { beforeMutation: () => "required" },
			requestTtlMs: 60_000,
			async run(_context, work) {
				return (await work(createGovernanceSqlSession(box.port))).result;
			},
		};
		const sharing = createGovernedSharing(
			{ tenantId: TENANT, actor: ALICE },
			attachment,
			undefined,
			TEST_GOVERNANCE_LISTING,
		);
		expect(await sharing.apply(id)).toEqual({ status: "REFUSED" });
		expect(box.rows.get(id)?.request.refusal).toBe("POLICY_INCOMPATIBLE");
		expect(factReads).toBe(0);
	}
});

test("SQL sessions scan request IDs and inspect only for the bound resource type", async () => {
	const box = modelPort();
	const scans: unknown[] = [];
	let rows: readonly string[] | "unavailable" = ["r1", "r2", "r3"];
	const port: GovernanceSqlPort = {
		...box.port,
		scanRequestIds: async (query) => {
			scans.push(query);
			return rows;
		},
		governanceInspect: async () => "allowed",
	};
	const unbound = createGovernanceSqlSession(port);
	expect(await unbound.scanRequestIds?.({ limit: 2 })).toBe("unavailable");
	expect(await unbound.governanceInspect?.({ type: "project", id: "p" }, "project:read")).toBe(
		"unavailable",
	);
	const bare = createGovernanceSqlSession(box.port, "project");
	expect(await bare.scanRequestIds?.({ limit: 2 })).toBe("unavailable");
	expect(await bare.governanceInspect?.({ type: "project", id: "p" }, "project:read")).toBe(
		"unavailable",
	);
	const session = createGovernanceSqlSession(port, "project");
	expect(await session.scanRequestIds?.({ limit: 2 })).toEqual({
		requestIds: ["r1", "r2"],
		exhausted: false,
	});
	expect(
		await session.scanRequestIds?.({
			limit: 3,
			after: "r0",
			resource: { type: "project", id: "p" },
		}),
	).toEqual({ requestIds: ["r1", "r2", "r3"], exhausted: true });
	expect(scans).toEqual([
		{ resourceType: "project", limit: 3 },
		{
			resourceType: "project",
			after: "r0",
			limit: 4,
			resource: { type: "project", id: "p" },
		},
	]);
	expect(
		await session.scanRequestIds?.({
			limit: 2,
			resource: { type: "folder", id: "f" },
		}),
	).toEqual({ requestIds: [], exhausted: true });
	expect(await session.scanRequestIds?.({ limit: 0 })).toBe("unavailable");
	rows = ["a", "b", "c", "d"];
	expect(await session.scanRequestIds?.({ limit: 2 })).toBe("unavailable");
	rows = "unavailable";
	expect(await session.scanRequestIds?.({ limit: 2 })).toBe("unavailable");
	expect(await session.governanceInspect?.({ type: "project", id: "p" }, "project:read")).toBe(
		"allowed",
	);
	expect(await session.governanceInspect?.({ type: "folder", id: "f" }, "folder:read")).toBe(
		"unavailable",
	);
});
