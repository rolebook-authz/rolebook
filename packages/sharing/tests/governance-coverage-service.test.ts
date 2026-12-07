import { expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import { governanceFoundationPayloadDigest } from "../src/governance-foundation-capture.js";
import {
	applyGovernanceFoundationSealDecision,
	createGovernanceFoundationRequest,
	EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
	evaluateGovernanceFoundationSeal,
	type GovernanceFoundationOutcomeLedger,
	type GovernanceFoundationRequest,
	type GovernanceFoundationSealEvidence,
	governanceFoundationRequiredGuards,
	governanceFoundationTransferInitiation,
	readGovernanceFoundationClock,
	recordGovernanceFoundationDecision,
} from "../src/governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_LIMITS,
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationDecisionRecord,
	type GovernanceFoundationOwnerConsent,
	type GovernanceFoundationRef,
} from "../src/governance-foundation-types.js";
import {
	governanceActorKey,
	governanceAdmitInheritance,
	governanceBindFlatSessionProof,
	type GovernanceInheritanceRecord,
	governanceRecordInheritanceProof,
} from "../src/governance-inheritance-proof.js";
import {
	createGovernanceFactAuthority,
	type GovernanceFactSourceQuery,
} from "../src/governance-session-facts.js";
import {
	createGovernanceRequestId,
	createGovernedSharing,
	type GovernanceAttachment,
	type GovernanceCommand,
	type GovernanceSession,
} from "../src/governance.js";
/**
 * Façade paths the happy-path service tests leave closed: a throwing command, the decision
 * bound, expired void, consent refusal, receipt adoption, cancellation races, sealed
 * reacquisition, and a transfer whose inheritance proof removes a deny.
 * The session is the production contract. Seal evidence is supplied by that session.
 */
import { TEST_GOVERNANCE_LISTING } from "./governance-listing-fixture.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const PAIR = {
	policyRevision: "policy-1",
	tenantRoleRevision: "roles-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
};
const EPOCH = "epoch-1";
const DEADLINE = 10_000;
const NOW = 1_000;

const denyPolicy = definePolicy({
	resources: { project: { actions: ["read", "manage_members"] } },
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "deny", permission: "project:read" },
			],
		},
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
		policy: denyPolicy,
		authority: absentFacts,
		managementPermission: "project:manage_members",
		boundRoles,
	};
}

function resource() {
	return { type: "project", id: "project-a", incarnation: "inc-1" };
}

function grantPayload() {
	return {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "grantRole" as const,
		tenantId,
		resource: resource(),
		target: { type: "user", id: viewer.id },
		role: "viewer",
		expiresAt: null,
		prior: { kind: "absent" as const },
	};
}

function publicRequestId(actor: { readonly type: string; readonly id: string }) {
	return createGovernanceRequestId({ tenantId, actor });
}

function createGrant(): GovernanceFoundationRequest {
	const requestId = publicRequestId(owner);
	const created = createGovernanceFoundationRequest({
		tenantId,
		requestId,
		executionKey: `ek-${requestId}`,
		requester: { ...owner },
		payload: grantPayload(),
		policyRolePair: { ...PAIR },
		threshold: 1,
		deadline: DEADLINE,
		restoreEpoch: EPOCH,
	});
	if (!created.ok) throw new Error("grant fixture refused");
	return created.request;
}

function createTransfer(requesterIsOwner: boolean): GovernanceFoundationRequest {
	const requester = requesterIsOwner ? owner : carol;
	const requestId = publicRequestId(requester);
	const fields = {
		tenantId,
		requestId,
		executionKey: `ek-${requestId}`,
		requester: { ...requester },
		payload: {
			version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
			command: "transferOwnership" as const,
			tenantId,
			resource: resource(),
			target: { type: "user", id: viewer.id },
			formerOwner: { mode: "none" as const },
			prior: {
				kind: "ownership" as const,
				owner: { ...owner },
				ownershipRevision: "or-1",
			},
		},
		policyRolePair: { ...PAIR },
		threshold: 1,
		deadline: DEADLINE,
		restoreEpoch: EPOCH,
	};
	const created = requesterIsOwner
		? createGovernanceFoundationRequest({
				...fields,
				ownerAuthorization: {
					now: readGovernanceFoundationClock(() => 500),
					eligibility: "eligible",
					guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
				},
			})
		: createGovernanceFoundationRequest(fields);
	if (!created.ok) throw new Error(`transfer fixture refused: ${created.disposition}`);
	return created.request;
}

function approve(
	request: GovernanceFoundationRequest,
	approver: GovernanceFoundationRef,
	decision: "approve" | "reject" = "approve",
): GovernanceFoundationRequest {
	const recorded = recordGovernanceFoundationDecision(request, {
		expectedRevision: request.revision,
		approver: { ...approver },
		decision,
		payloadDigest: request.payloadDigest,
		policyRolePair: { ...request.policyRolePair },
		principalClosure: [{ ...approver }],
		now: readGovernanceFoundationClock(() => 600),
	});
	if (!recorded.ok) throw new Error(`decision fixture refused: ${recorded.reason}`);
	return recorded.request;
}

function partyRole(
	request: GovernanceFoundationRequest,
	approver: GovernanceFoundationRef,
): "approver" | "sponsor" {
	if (request.payload.command !== "transferOwnership") return "approver";
	const prior = request.payload.prior.owner;
	if (
		governanceFoundationTransferInitiation(request) === "owner_sponsor" &&
		prior.type === approver.type &&
		prior.id === approver.id
	) {
		return "sponsor";
	}
	return "approver";
}

function sealFor(
	request: GovernanceFoundationRequest,
	now: number,
	incarnation = request.payload.resource.incarnation,
): GovernanceFoundationSealEvidence {
	const parties = request.decisions.map((decision) => {
		const approver = { type: decision.approver.type, id: decision.approver.id };
		const names =
			governanceFoundationRequiredGuards(request.payload.command, partyRole(request, approver)) ??
			[];
		const guards: Record<string, string> = {};
		for (const name of names) guards[name] = "ALLOWED";
		return { approver, closure: [approver], eligibility: "eligible" as const, guards };
	});
	const pair = request.policyRolePair;
	const revokedRole =
		request.payload.command === "revokeMember"
			? {
					role: request.payload.prior.role,
					policyRolePair: { ...pair },
					closure: [{ role: request.payload.prior.role, effects: ["allow" as const] }],
				}
			: undefined;
	const ownerEvidence =
		governanceFoundationTransferInitiation(request) === "owner_consent"
			? {
					eligibility: "eligible" as const,
					guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
				}
			: undefined;
	return {
		now: readGovernanceFoundationClock(() => now),
		policy: {
			pair: {
				policyRevision: pair.policyRevision,
				tenantRoleRevision: pair.tenantRoleRevision,
				governanceRuleId: pair.governanceRuleId,
				governanceRuleRevision: pair.governanceRuleRevision,
			},
			threshold: request.threshold,
		},
		current: { incarnation, prior: structuredClone(request.payload.prior) },
		target: { eligibility: "eligible", kind: "user" },
		parties,
		...(revokedRole ? { revokedRole } : {}),
		...(ownerEvidence ? { owner: ownerEvidence } : {}),
	};
}

function seal(request: GovernanceFoundationRequest): GovernanceFoundationRequest {
	const decision = evaluateGovernanceFoundationSeal(request, sealFor(request, NOW));
	if (decision.kind !== "seal") throw new Error(`fixture did not seal: ${decision.kind}`);
	const applied = applyGovernanceFoundationSealDecision(request, decision, request.revision);
	if (!applied.ok) throw new Error("fixture seal was refused");
	return applied.request;
}

function proofFor(request: GovernanceFoundationRequest): GovernanceInheritanceRecord {
	if (request.payload.command !== "transferOwnership") throw new Error("proof is for a transfer");
	const priorOwner = request.payload.prior.owner;
	return {
		policy: denyPolicy,
		inheritingTypes: new Set<string>(),
		chain: [{ type: request.payload.resource.type, id: request.payload.resource.id }],
		projection: {
			memberships: [],
			identityAssignments: [],
			owners: [
				{
					scope: { type: request.payload.resource.type, id: request.payload.resource.id },
					subject: { type: priorOwner.type, id: priorOwner.id },
					ownershipRole: "project_owner",
				},
			],
			resourceType: request.payload.resource.type,
		},
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
		owner: priorOwner,
		targetKind: "user",
		closures: new Map([[governanceActorKey(priorOwner), [priorOwner]]]),
	};
}

function consentFlipping(
	consent: GovernanceFoundationOwnerConsent,
	flipAt: number,
): GovernanceFoundationOwnerConsent {
	const copy: Record<string, unknown> = { ...consent };
	let reads = 0;
	Object.defineProperty(copy, "invalidationReason", {
		enumerable: true,
		get() {
			reads += 1;
			return reads < flipAt ? null : "OWNER_CONSENT_MISMATCH";
		},
	});
	return copy as unknown as GovernanceFoundationOwnerConsent;
}

function bindingFlipping(
	consent: GovernanceFoundationOwnerConsent,
): GovernanceFoundationOwnerConsent {
	const copy: Record<string, unknown> = { ...consent };
	let reads = 0;
	Object.defineProperty(copy, "ownershipRevision", {
		enumerable: true,
		get() {
			reads += 1;
			return reads === 1 ? consent.ownershipRevision : "other-rev";
		},
	});
	return copy as unknown as GovernanceFoundationOwnerConsent;
}

function harness(actor: { readonly type: string; readonly id: string } = owner) {
	let committed = new Map<
		string,
		{ request: GovernanceFoundationRequest; ledger: GovernanceFoundationOutcomeLedger }
	>();
	let effects = 0;
	const controls = {
		now: NOW,
		incarnation: undefined as string | undefined,
		saveResult: "ok" as "ok" | "conflict" | "unavailable",
		effect: "applied" as "applied" | "unavailable" | "conflict",
		eligibility: "eligible" as "eligible" | "ineligible" | "unavailable",
		saves: 0,
		effectReads: 0,
		seal: undefined as
			| ((
					request: GovernanceFoundationRequest,
			  ) => Promise<GovernanceFoundationSealEvidence | "unavailable">)
			| undefined,
	};
	const attachment: GovernanceAttachment = {
		binding: { executor: {}, identity: {} },
		gate: { beforeMutation: () => "required" },
		requestTtlMs: 60_000,
		async run(_context, work) {
			const draft = new Map(committed);
			let staged = false;
			const session: GovernanceSession = {
				now: async () => controls.now,
				restoreEpoch: async () => EPOCH,
				governingRule: async () => ({ ...PAIR, threshold: 1 }),
				callerEligibility: async () => controls.eligibility,
				callerClosure: async () => [{ type: actor.type, id: actor.id }],
				ownerTransferGuards: async () => ({
					eligibility: "eligible",
					guards: { "management.ownership": "ALLOWED", "ownership.post_state": "ALLOWED" },
				}),
				load: async (requestId) => {
					const held = draft.get(requestId);
					return held ? { request: held.request, ledger: held.ledger } : "absent";
				},
				save: async (request, ledger) => {
					controls.saves += 1;
					if (controls.saveResult !== "ok") return controls.saveResult;
					const existing = draft.get(request.requestId);
					if (existing && existing.request.payloadDigest !== request.payloadDigest)
						return "conflict";
					draft.set(request.requestId, { request, ledger });
					return "ok";
				},
				commitEffect: async () => {
					controls.effectReads += 1;
					if (controls.effect === "applied") staged = true;
					return controls.effect;
				},
				sealEvidence: async (request) => {
					if (controls.seal) return controls.seal(request);
					governanceBindFlatSessionProof(request);
					return sealFor(request, controls.now, controls.incarnation);
				},
				factSources: async (query) => modeledFactSources(query),
			};
			const outcome = await work(session);
			if (outcome.commit) {
				committed = draft;
				if (staged) effects += 1;
			}
			return outcome.result;
		},
	};
	return {
		controls,
		sharing: createGovernedSharing(
			{ tenantId, actor },
			attachment,
			undefined,
			TEST_GOVERNANCE_LISTING,
		),
		effects: () => effects,
		held: (id: string) => committed.get(id),
		plant(
			request: GovernanceFoundationRequest,
			ledger: GovernanceFoundationOutcomeLedger = EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
		) {
			committed.set(request.requestId, { request, ledger });
		},
	};
}

test("a command whose resource cannot be read is refused and stores nothing", async () => {
	const { sharing, controls, held } = harness();
	const command = {
		kind: "grantRole" as const,
		requestId: publicRequestId(owner),
		target: { type: "user", id: viewer.id },
		role: "viewer",
		expiresAt: null,
		prior: { kind: "absent" as const },
		get resource(): GovernanceCommand["resource"] {
			throw new Error("resource unreadable");
		},
	};
	expect(await sharing.request(command)).toEqual({ status: "REFUSED" });
	expect(controls.saves).toBe(0);
	expect(held(command.requestId)).toBeUndefined();
});

test("the decision bound refuses one more approval and keeps the recorded set", async () => {
	const { sharing, controls, plant, held } = harness(carol);
	const open = createGrant();
	const decisions: GovernanceFoundationDecisionRecord[] = [];
	for (let index = 0; index < GOVERNANCE_FOUNDATION_LIMITS.maxDecisions; index += 1) {
		decisions.push({
			tenantId,
			requestId: open.requestId,
			approver: { type: "user", id: `seat-${index}` },
			decision: "approve",
			payloadDigest: open.payloadDigest,
			policyRolePair: open.policyRolePair,
			principalDigest: "ab".repeat(32),
			recordedAt: 600,
		});
	}
	plant({ ...open, decisions });
	expect(await sharing.approve(open.requestId)).toEqual({ status: "REFUSED" });
	expect(controls.saves).toBe(0);
	expect(held(open.requestId)?.request.decisions).toHaveLength(
		GOVERNANCE_FOUNDATION_LIMITS.maxDecisions,
	);
	expect(held(open.requestId)?.request.state).toBe("open");
});

test("an expired open request is voided and a failed save leaves it open", async () => {
	const { sharing, controls, plant, held } = harness();
	const open = approve(createGrant(), carol);
	plant(open);
	controls.now = DEADLINE;
	expect(await sharing.resolve(open.requestId)).toEqual({ status: "VOID" });
	const voided = held(open.requestId);
	if (!voided) throw new Error("void was not stored");
	expect(voided.request.state).toBe("void");
	expect(voided.ledger.map((row) => row.kind)).toEqual(["void"]);
	expect(voided.ledger[0]?.payloadDigest).toBe(open.payloadDigest);
	expect(governanceFoundationPayloadDigest(voided.request.payload)).toBe(open.payloadDigest);

	const again = approve(createGrant(), carol);
	plant(again);
	controls.saveResult = "conflict";
	expect(await sharing.resolve(again.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(held(again.requestId)?.request.state).toBe("open");
	expect(held(again.requestId)?.ledger).toEqual([]);
});

test("a sealed consent whose binding changes is refused without an effect", async () => {
	const { sharing, controls, plant, held, effects } = harness();
	const sealed = seal(approve(createTransfer(true), carol));
	if (!sealed.ownerConsent) throw new Error("consent missing");
	plant({ ...sealed, ownerConsent: bindingFlipping(sealed.ownerConsent) });
	expect(await sharing.apply(sealed.requestId)).toEqual({ status: "REFUSED" });
	expect(controls.effectReads).toBe(0);
	expect(effects()).toBe(0);
	const refused = held(sealed.requestId);
	if (!refused) throw new Error("refusal was not stored");
	expect(refused.request.state).toBe("refused");
	expect(refused.request.refusal).toBe("OWNER_CONSENT_MISMATCH");
	expect(refused.request.ownerConsent?.invalidationReason).toBe("OWNER_CONSENT_MISMATCH");
	expect(refused.ledger).toEqual([]);
});

test("an already invalidated consent is refused and a lost save keeps the seal", async () => {
	const { sharing, controls, plant, held, effects } = harness();
	const sealed = seal(approve(createTransfer(true), carol));
	if (!sealed.ownerConsent) throw new Error("consent missing");
	plant({ ...sealed, ownerConsent: consentFlipping(sealed.ownerConsent, 2) });
	expect(await sharing.apply(sealed.requestId)).toEqual({ status: "REFUSED" });
	expect(effects()).toBe(0);
	expect(held(sealed.requestId)?.request.state).toBe("refused");
	expect(held(sealed.requestId)?.request.refusal).toBe("OWNER_CONSENT_MISMATCH");

	const lost = seal(approve(createTransfer(true), carol));
	if (!lost.ownerConsent) throw new Error("consent missing");
	plant({ ...lost, ownerConsent: bindingFlipping(lost.ownerConsent) });
	controls.saveResult = "conflict";
	expect(await sharing.apply(lost.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(held(lost.requestId)?.request.state).toBe("sealed");
});

test("a stored receipt or void is adopted and a mismatched digest is not", async () => {
	const { sharing, controls, plant, held, effects } = harness();
	const sealed = seal(approve(createGrant(), carol));
	if (!sealed.execution) throw new Error("execution missing");
	const receipt = {
		tenantId,
		executionKey: sealed.execution.executionKey,
		attempt: sealed.execution.attempt,
		kind: "receipt" as const,
		requestId: sealed.requestId,
		payloadDigest: sealed.payloadDigest,
	};
	plant(sealed, [receipt]);
	expect(await sharing.apply(sealed.requestId)).toEqual({ status: "APPLIED" });
	expect(controls.effectReads).toBe(0);
	expect(effects()).toBe(0);
	expect(held(sealed.requestId)?.request.state).toBe("applied");
	expect(held(sealed.requestId)?.ledger).toEqual([receipt]);

	const voided = seal(approve(createGrant(), carol));
	if (!voided.execution) throw new Error("execution missing");
	const voidRow = {
		tenantId,
		executionKey: voided.execution.executionKey,
		attempt: voided.execution.attempt,
		kind: "void" as const,
		requestId: voided.requestId,
		payloadDigest: voided.payloadDigest,
	};
	plant(voided, [voidRow]);
	expect(await sharing.apply(voided.requestId)).toEqual({ status: "VOID" });
	expect(held(voided.requestId)?.request.state).toBe("void");
	expect(controls.effectReads).toBe(0);

	const mismatched = seal(approve(createGrant(), carol));
	if (!mismatched.execution) throw new Error("execution missing");
	plant(mismatched, [
		{
			tenantId,
			executionKey: mismatched.execution.executionKey,
			attempt: mismatched.execution.attempt,
			kind: "receipt",
			requestId: "other-req",
			payloadDigest: mismatched.payloadDigest,
		},
	]);
	expect(await sharing.apply(mismatched.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(held(mismatched.requestId)?.request.state).toBe("sealed");

	const otherDigest = seal(approve(createGrant(), carol));
	if (!otherDigest.execution) throw new Error("execution missing");
	plant(otherDigest, [
		{
			tenantId,
			executionKey: otherDigest.execution.executionKey,
			attempt: otherDigest.execution.attempt,
			kind: "receipt",
			requestId: otherDigest.requestId,
			payloadDigest: "ab".repeat(32),
		},
	]);
	expect(await sharing.apply(otherDigest.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(held(otherDigest.requestId)?.request.state).toBe("sealed");

	const unsaved = seal(approve(createGrant(), carol));
	if (!unsaved.execution) throw new Error("execution missing");
	plant(unsaved, [
		{
			tenantId,
			executionKey: unsaved.execution.executionKey,
			attempt: unsaved.execution.attempt,
			kind: "receipt",
			requestId: unsaved.requestId,
			payloadDigest: unsaved.payloadDigest,
		},
	]);
	controls.saveResult = "unavailable";
	expect(await sharing.apply(unsaved.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(held(unsaved.requestId)?.request.state).toBe("sealed");
});

test("a consent that fails only at receipt time is unavailable and cannot commit", async () => {
	const { sharing, controls, plant, held, effects } = harness();
	const sealed = seal(approve(createTransfer(true), carol));
	if (!sealed.ownerConsent) throw new Error("consent missing");
	plant({ ...sealed, ownerConsent: consentFlipping(sealed.ownerConsent, 3) });
	expect(await sharing.apply(sealed.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(controls.effectReads).toBe(1);
	expect(effects()).toBe(0);
	expect(controls.saves).toBe(0);
	const aborted = held(sealed.requestId);
	expect(aborted?.request.state).toBe("sealed");
	expect(aborted?.ledger).toEqual([]);

	expect(await sharing.apply(sealed.requestId)).toEqual({ status: "REFUSED" });
	expect(controls.effectReads).toBe(1);
	expect(effects()).toBe(0);
	const refused = held(sealed.requestId);
	expect(refused?.request.state).toBe("refused");
	expect(refused?.request.refusal).toBe("OWNER_CONSENT_MISMATCH");
	expect(refused?.ledger).toEqual([]);
});
test("a later attempt with no prior void does not commit an effect", async () => {
	const { sharing, controls, plant, held, effects } = harness();
	const sealed = seal(approve(createGrant(), carol));
	if (!sealed.execution) throw new Error("execution missing");
	plant({ ...sealed, execution: { executionKey: sealed.execution.executionKey, attempt: 1 } });
	expect(await sharing.apply(sealed.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(controls.effectReads).toBe(1);
	expect(effects()).toBe(0);
	expect(held(sealed.requestId)?.request.state).toBe("sealed");
	expect(held(sealed.requestId)?.ledger).toEqual([]);
});

test("cancelling a sealed request discloses APPROVED and writes nothing", async () => {
	const { sharing, controls, plant, held } = harness();
	const sealed = seal(approve(createGrant(), carol));
	plant(sealed);
	expect(await sharing.cancel(sealed.requestId)).toEqual({ status: "APPROVED" });
	expect(controls.saves).toBe(0);
	expect(held(sealed.requestId)?.request.state).toBe("sealed");
});

test("a revision that moves during cancellation is unavailable", async () => {
	const { sharing, plant, held } = harness();
	const open = createGrant();
	let reads = 0;
	const racing = new Proxy(open, {
		get(target, prop, receiver) {
			if (prop === "revision") {
				reads += 1;
				return target.revision + reads - 1;
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	plant(racing);
	expect(await sharing.cancel(open.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(reads).toBeGreaterThan(1);
	expect(held(open.requestId)?.request.state).toBe("open");
});

test("sealed reacquisition rejects, refuses, and drops an execution key that is the request id", async () => {
	const { sharing, controls, plant, held, effects } = harness();
	const rejected = approve(createGrant(), carol, "reject");
	plant({ ...rejected, state: "sealed" });
	expect(await sharing.apply(rejected.requestId)).toEqual({ status: "REJECTED" });
	expect(held(rejected.requestId)?.request.state).toBe("rejected");
	expect(effects()).toBe(0);

	const refused = seal(approve(createGrant(), carol));
	plant(refused);
	controls.incarnation = "inc-2";
	expect(await sharing.apply(refused.requestId)).toEqual({ status: "REFUSED" });
	expect(held(refused.requestId)?.request.state).toBe("refused");
	expect(held(refused.requestId)?.request.refusal).toBe("INCARNATION_MISMATCH");

	const collided = seal(approve(createGrant(), carol));
	if (!collided.execution) throw new Error("execution missing");
	plant({ ...collided, execution: { executionKey: collided.requestId, attempt: 0 } });
	controls.incarnation = undefined;
	expect(await sharing.apply(collided.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(held(collided.requestId)?.request.state).toBe("sealed");

	const unsaved = seal(approve(createGrant(), carol));
	plant(unsaved);
	controls.incarnation = "inc-9";
	controls.saveResult = "conflict";
	expect(await sharing.apply(unsaved.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(held(unsaved.requestId)?.request.state).toBe("sealed");
	expect(controls.effectReads).toBe(0);
});

test("a transfer that removes a deny is refused and the effect is not staged", async () => {
	const { sharing, controls, plant, held, effects } = harness(carol);
	const open = approve(createTransfer(false), owner);
	plant(open);
	const input = proofFor(open);
	expect(governanceRecordInheritanceProof(open, input)).toBe("ok");
	const decision = evaluateGovernanceFoundationSeal(open, sealFor(open, NOW));
	expect(decision.kind).toBe("seal");
	expect(governanceAdmitInheritance(open, decision)).toEqual({
		kind: "forbidden",
		code: "EXPLICIT_DENY",
	});
	controls.seal = async (request) => {
		if (governanceRecordInheritanceProof(request, proofFor(request)) !== "ok") return "unavailable";
		return sealFor(request, NOW);
	};
	expect(await sharing.apply(open.requestId)).toEqual({ status: "REFUSED" });
	expect(controls.effectReads).toBe(0);
	expect(effects()).toBe(0);
	expect(held(open.requestId)?.request.state).toBe("refused");
	expect(held(open.requestId)?.request.refusal).toBe("EXPLICIT_DENY");
	expect(held(open.requestId)?.ledger).toEqual([]);
});

test("a persisted sealed request applies inheritance admission before the effect", async () => {
	const denied = harness(carol);
	const sealedDeny = seal(approve(createTransfer(false), owner));
	expect(
		evaluateGovernanceFoundationSeal(sealedDeny, sealFor(sealedDeny, NOW), "sealed").kind,
	).toBe("seal");
	denied.plant(sealedDeny);
	denied.controls.seal = async (request) => {
		if (governanceRecordInheritanceProof(request, proofFor(request)) !== "ok") return "unavailable";
		return sealFor(request, NOW);
	};
	expect(await denied.sharing.apply(sealedDeny.requestId)).toEqual({ status: "REFUSED" });
	expect(denied.controls.effectReads).toBe(0);
	expect(denied.effects()).toBe(0);
	expect(denied.held(sealedDeny.requestId)?.request.state).toBe("refused");
	expect(denied.held(sealedDeny.requestId)?.request.refusal).toBe("EXPLICIT_DENY");
	expect(denied.held(sealedDeny.requestId)?.ledger).toEqual([]);

	const bounded = harness();
	const sealedBound = seal(approve(createGrant(), carol));
	const boundDecision = evaluateGovernanceFoundationSeal(
		sealedBound,
		sealFor(sealedBound, NOW),
		"sealed",
	);
	expect(boundDecision.kind).toBe("seal");
	const target = { type: "user" as const, id: viewer.id };
	const boundPolicy = definePolicy({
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
	const counted = (count: number, subject: { readonly type: string; readonly id: string }) =>
		Array.from({ length: count }, (_, index) => ({
			scope: { type: "project" as const, id: `r-${subject.id}-${index}` },
			subject,
			policyRole: "project_viewer",
			expiresAt: null,
		}));
	const inheritingGrant = (
		memberships: ReturnType<typeof counted>,
	): GovernanceInheritanceRecord => ({
		policy: boundPolicy,
		inheritingTypes: new Set(["project", "document"]),
		chain: [{ type: "project", id: "project-a" }],
		projection: {
			memberships,
			identityAssignments: [],
			owners: [
				{
					scope: { type: "project", id: "project-a" },
					subject: { type: "user", id: owner.id },
					ownershipRole: "project_owner",
				},
			],
			resourceType: "project",
		},
		memberRoles: { viewer: "project_viewer" },
		ownershipRole: "project_owner",
		owner,
		targetKind: "user",
		closures: new Map([
			[governanceActorKey(target), [target]],
			[governanceActorKey(carol), [carol]],
			[governanceActorKey(owner), [owner]],
		]),
	});
	const boundRecord = inheritingGrant(counted(255, target));
	expect(governanceRecordInheritanceProof(sealedBound, boundRecord)).toBe("ok");
	if (boundDecision.kind === "seal") {
		expect(governanceAdmitInheritance(sealedBound, boundDecision)).toEqual({
			kind: "noncompliance",
			code: "NOT_GRANTED",
		});
	}
	bounded.plant(sealedBound);
	bounded.controls.seal = async (request) => {
		if (governanceRecordInheritanceProof(request, boundRecord) !== "ok") return "unavailable";
		return sealFor(request, NOW);
	};
	expect(await bounded.sharing.apply(sealedBound.requestId)).toEqual({ status: "REFUSED" });
	expect(bounded.controls.effectReads).toBe(0);
	expect(bounded.effects()).toBe(0);
	expect(bounded.held(sealedBound.requestId)?.request.state).toBe("refused");
	expect(bounded.held(sealedBound.requestId)?.request.refusal).toBe("NOT_GRANTED");
	expect(bounded.held(sealedBound.requestId)?.ledger).toEqual([]);

	const replayed = harness(carol);
	const sealedReplay = seal(approve(createTransfer(false), owner));
	if (!sealedReplay.execution) throw new Error("execution missing");
	replayed.plant(sealedReplay, [
		{
			tenantId,
			executionKey: sealedReplay.execution.executionKey,
			attempt: sealedReplay.execution.attempt,
			kind: "receipt",
			requestId: sealedReplay.requestId,
			payloadDigest: sealedReplay.payloadDigest,
		},
	]);
	replayed.controls.seal = async (request) => {
		if (governanceRecordInheritanceProof(request, proofFor(request)) !== "ok") return "unavailable";
		return sealFor(request, NOW);
	};
	expect(await replayed.sharing.apply(sealedReplay.requestId)).toEqual({ status: "APPLIED" });
	expect(replayed.controls.effectReads).toBe(0);
	expect(replayed.effects()).toBe(0);
	expect(replayed.held(sealedReplay.requestId)?.request.state).toBe("applied");
	const pending = harness();
	const sealedPending = seal(approve(createGrant(), carol));
	const pendingDecision = evaluateGovernanceFoundationSeal(
		sealedPending,
		sealFor(sealedPending, NOW),
		"sealed",
	);
	expect(pendingDecision.kind).toBe("seal");
	const pendingRecord = inheritingGrant(counted(256, carol));
	expect(governanceRecordInheritanceProof(sealedPending, pendingRecord)).toBe("ok");
	if (pendingDecision.kind === "seal") {
		expect(governanceAdmitInheritance(sealedPending, pendingDecision)).toBe("pending");
	}
	pending.plant(sealedPending);
	pending.controls.seal = async (request) => {
		if (governanceRecordInheritanceProof(request, pendingRecord) !== "ok") return "unavailable";
		return sealFor(request, NOW);
	};
	expect(await pending.sharing.apply(sealedPending.requestId)).toEqual({ status: "PENDING" });
	expect(pending.controls.effectReads).toBe(0);
	expect(pending.effects()).toBe(0);
	expect(pending.held(sealedPending.requestId)?.request.state).toBe("sealed");

	const missing = harness();
	const sealedMissing = seal(approve(createGrant(), carol));
	expect(
		evaluateGovernanceFoundationSeal(sealedMissing, sealFor(sealedMissing, NOW), "sealed").kind,
	).toBe("seal");
	missing.plant(sealedMissing);
	missing.controls.seal = async (request) => sealFor(request, NOW);
	expect(await missing.sharing.apply(sealedMissing.requestId)).toEqual({ status: "UNAVAILABLE" });
	expect(missing.controls.effectReads).toBe(0);
	expect(missing.effects()).toBe(0);
	expect(missing.held(sealedMissing.requestId)?.request.state).toBe("sealed");

	const unsavedRefusal = harness(carol);
	const sealedUnsaved = seal(approve(createTransfer(false), owner));
	expect(
		evaluateGovernanceFoundationSeal(sealedUnsaved, sealFor(sealedUnsaved, NOW), "sealed").kind,
	).toBe("seal");
	unsavedRefusal.plant(sealedUnsaved);
	unsavedRefusal.controls.saveResult = "conflict";
	unsavedRefusal.controls.seal = async (request) => {
		if (governanceRecordInheritanceProof(request, proofFor(request)) !== "ok") return "unavailable";
		return sealFor(request, NOW);
	};
	expect(await unsavedRefusal.sharing.apply(sealedUnsaved.requestId)).toEqual({
		status: "UNAVAILABLE",
	});
	expect(unsavedRefusal.controls.effectReads).toBe(0);
	expect(unsavedRefusal.effects()).toBe(0);
	expect(unsavedRefusal.held(sealedUnsaved.requestId)?.request.state).toBe("sealed");
	expect(unsavedRefusal.held(sealedUnsaved.requestId)?.ledger).toEqual([]);
});
