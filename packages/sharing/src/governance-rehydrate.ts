/**
 * Rehydrate a foundation request from governance-store rows, and the row shapes those stores insert.
 * Revision is the SQL compare-and-swap value: approval rows do not bump it. A row that does not
 * round-trip through the foundation capture is malformed and is never repaired.
 */
import { createHash } from "node:crypto";
import {
	canonicalGovernanceFoundationJson,
	captureGovernanceFoundationPayload,
	captureGovernanceFoundationPolicyRolePair,
	captureGovernanceFoundationPriorWitness,
	captureGovernanceFoundationRef,
	governanceFoundationOpaqueId,
} from "./governance-foundation-capture.js";
import {
	reconstructGovernanceFoundationOwnerConsent,
	type GovernanceFoundationOutcomeLedger,
} from "./governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_LIMITS,
	GOVERNANCE_FOUNDATION_OUTCOME_KINDS,
	GOVERNANCE_FOUNDATION_REFUSAL_CODES,
	GOVERNANCE_FOUNDATION_REQUEST_STATES,
	type GovernanceFoundationDecisionRecord,
	type GovernanceFoundationOutcome,
	type GovernanceFoundationRefusalCode,
	type GovernanceFoundationRequest,
	type GovernanceFoundationRequestState,
} from "./governance-foundation-types.js";

const MALFORMED = Object.freeze({ ok: false as const, reason: "malformed_row" as const });
const DIGEST = /^[0-9a-f]{64}$/;

export type GovernanceFoundationRehydration =
	| {
			readonly ok: true;
			readonly request: GovernanceFoundationRequest;
			readonly ledger: GovernanceFoundationOutcomeLedger;
	  }
	| { readonly ok: false; readonly reason: "malformed_row" };

export interface GovernanceFoundationRequestInsert {
	readonly tenant_id: string;
	readonly request_id: string;
	readonly requester_type: string;
	readonly requester_id: string;
	readonly command: GovernanceFoundationRequest["payload"]["command"];
	readonly payload_json: string;
	readonly payload_digest: string;
	readonly resource_type: string;
	readonly resource_id: string;
	readonly resource_incarnation: string;
	readonly prior_witness_json: string;
	readonly policy_revision: string;
	readonly tenant_role_revision: string;
	readonly governance_rule_id: string;
	readonly governance_rule_revision: string;
	readonly threshold: number;
	readonly deadline: number;
	readonly restore_epoch: string;
	readonly execution_key: string;
}

export interface GovernanceFoundationApprovalInsert {
	readonly tenant_id: string;
	readonly request_id: string;
	readonly approver_type: string;
	readonly approver_id: string;
	readonly decision: "approve" | "reject";
	readonly payload_digest: string;
	readonly policy_revision: string;
	readonly tenant_role_revision: string;
	readonly governance_rule_id: string;
	readonly governance_rule_revision: string;
	readonly principal_digest: string;
}

export interface GovernanceFoundationConsentInsert {
	readonly tenant_id: string;
	readonly request_id: string;
	readonly payload_digest: string;
	readonly resource_type: string;
	readonly resource_id: string;
	readonly resource_incarnation: string;
	readonly owner_type: string;
	readonly owner_id: string;
	readonly ownership_revision: string;
	readonly policy_revision: string;
	readonly tenant_role_revision: string;
	readonly governance_rule_id: string;
	readonly governance_rule_revision: string;
}

export interface GovernanceFoundationOutcomeInsert {
	readonly tenant_id: string;
	readonly execution_key: string;
	readonly attempt: number;
	readonly kind: "receipt" | "void";
	readonly request_id: string;
	readonly payload_digest: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number): number | undefined {
	const number =
		typeof value === "number"
			? value
			: typeof value === "bigint"
				? Number(value)
				: typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)
					? Number(value)
					: Number.NaN;
	return Number.isSafeInteger(number) && number >= min && number <= max ? number : undefined;
}

function digest(value: unknown): value is string {
	return typeof value === "string" && DIGEST.test(value);
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return typeof value === "string" && (values as readonly string[]).includes(value);
}

function opaque(value: unknown): string | undefined {
	return governanceFoundationOpaqueId(value) ? value : undefined;
}

function stateOf(value: unknown): GovernanceFoundationRequestState | undefined {
	return oneOf(GOVERNANCE_FOUNDATION_REQUEST_STATES, value) ? value : undefined;
}

function refusalOf(value: unknown): GovernanceFoundationRefusalCode | null | undefined {
	if (value === null) return null;
	return oneOf(GOVERNANCE_FOUNDATION_REFUSAL_CODES, value) ? value : undefined;
}

function decisionFrom(row: unknown): GovernanceFoundationDecisionRecord | undefined {
	const source = record(row);
	if (!source) return undefined;
	const approver = captureGovernanceFoundationRef({
		type: source.approver_type,
		id: source.approver_id,
	});
	const pair = captureGovernanceFoundationPolicyRolePair({
		policyRevision: source.policy_revision,
		tenantRoleRevision: source.tenant_role_revision,
		governanceRuleId: source.governance_rule_id,
		governanceRuleRevision: source.governance_rule_revision,
	});
	const tenantId = opaque(source.tenant_id);
	const requestId = opaque(source.request_id);
	const recordedAt = integer(source.recorded_at, 0, Number.MAX_SAFE_INTEGER);
	if (
		!approver ||
		!pair ||
		!tenantId ||
		!requestId ||
		!digest(source.payload_digest) ||
		!digest(source.principal_digest) ||
		!oneOf(["approve", "reject"] as const, source.decision) ||
		recordedAt === undefined
	)
		return undefined;
	return Object.freeze({
		tenantId,
		requestId,
		approver,
		decision: source.decision,
		payloadDigest: source.payload_digest,
		policyRolePair: pair,
		principalDigest: source.principal_digest,
		recordedAt,
	});
}

function outcomeFrom(row: unknown): GovernanceFoundationOutcome | undefined {
	const source = record(row);
	if (!source) return undefined;
	const tenantId = opaque(source.tenant_id);
	const executionKey = opaque(source.execution_key);
	const requestId = opaque(source.request_id);
	const attempt = integer(source.attempt, 0, Number.MAX_SAFE_INTEGER);
	if (
		!tenantId ||
		!executionKey ||
		!requestId ||
		!digest(source.payload_digest) ||
		!oneOf(GOVERNANCE_FOUNDATION_OUTCOME_KINDS, source.kind) ||
		attempt === undefined
	)
		return undefined;
	return Object.freeze({
		tenantId,
		executionKey,
		attempt,
		kind: source.kind,
		requestId,
		payloadDigest: source.payload_digest,
	});
}

function attemptFor(
	state: GovernanceFoundationRequestState,
	outcomes: readonly GovernanceFoundationOutcome[],
): number | undefined {
	// After a writer commits the effect receipt, a crash before request reconciliation leaves
	// a sealed row. Restore adopts the committed receipt for that attempt.
	if (state === "applied" || (state === "sealed" && outcomes.length > 0)) {
		const receipts = outcomes.filter((outcome) => outcome.kind === "receipt");
		const receipt = receipts[0];
		if (receipts.length !== 1 || receipt === undefined) return undefined;
		if (state === "sealed" && outcomes.length !== receipt.attempt + 1) return undefined;
		if (outcomes.some((outcome) => outcome.kind === "void" && outcome.attempt >= receipt.attempt))
			return undefined;
		return receipt.attempt;
	}
	if (state === "void") {
		const latest = outcomes.reduce<GovernanceFoundationOutcome | undefined>(
			(best, outcome) => (best === undefined || outcome.attempt > best.attempt ? outcome : best),
			undefined,
		);
		return latest?.kind === "void" ? latest.attempt : undefined;
	}
	return outcomes.length === 0 ? 0 : undefined;
}

export function rehydrateGovernanceFoundationRequest(input: {
	readonly request: unknown;
	readonly approvals: readonly unknown[];
	readonly consent: unknown | null;
	readonly outcomes: readonly unknown[];
}): GovernanceFoundationRehydration {
	const source = record(input.request);
	if (!source || !Array.isArray(input.approvals) || !Array.isArray(input.outcomes))
		return MALFORMED;
	let parsed: unknown;
	let priorParsed: unknown;
	try {
		parsed = JSON.parse(String(source.payload_json));
		priorParsed = JSON.parse(String(source.prior_witness_json));
	} catch {
		return MALFORMED;
	}
	const captured = captureGovernanceFoundationPayload(parsed);
	const prior = captureGovernanceFoundationPriorWitness(priorParsed);
	const requester = captureGovernanceFoundationRef({
		type: source.requester_type,
		id: source.requester_id,
	});
	const pair = captureGovernanceFoundationPolicyRolePair({
		policyRevision: source.policy_revision,
		tenantRoleRevision: source.tenant_role_revision,
		governanceRuleId: source.governance_rule_id,
		governanceRuleRevision: source.governance_rule_revision,
	});
	const tenantId = opaque(source.tenant_id);
	const requestId = opaque(source.request_id);
	const restoreEpoch = opaque(source.restore_epoch);
	const executionKey = opaque(source.execution_key);
	const status = stateOf(source.status);
	const refusal = refusalOf(source.refusal_code);
	const threshold = integer(source.threshold, 0, GOVERNANCE_FOUNDATION_LIMITS.maxThreshold);
	const deadline = integer(source.deadline, 0, Number.MAX_SAFE_INTEGER);
	const revision = integer(source.cas_revision, 0, Number.MAX_SAFE_INTEGER);
	if (
		!captured.ok ||
		!prior ||
		!requester ||
		!pair ||
		!tenantId ||
		!requestId ||
		!restoreEpoch ||
		!executionKey ||
		!status ||
		refusal === undefined ||
		threshold === undefined ||
		deadline === undefined ||
		revision === undefined ||
		!digest(source.payload_digest) ||
		captured.digest !== source.payload_digest ||
		captured.payload.tenantId !== tenantId ||
		captured.payload.command !== source.command ||
		captured.payload.resource.type !== source.resource_type ||
		captured.payload.resource.id !== source.resource_id ||
		captured.payload.resource.incarnation !== source.resource_incarnation ||
		canonicalGovernanceFoundationJson(captured.payload.prior) !==
			canonicalGovernanceFoundationJson(prior) ||
		(status === "refused") !== (refusal !== null)
	)
		return MALFORMED;
	const decisions: GovernanceFoundationDecisionRecord[] = [];
	const seen = new Set<string>();
	for (const row of input.approvals) {
		const decision = decisionFrom(row);
		if (
			!decision ||
			decision.tenantId !== tenantId ||
			decision.requestId !== requestId ||
			decision.payloadDigest !== captured.digest
		)
			return MALFORMED;
		const key = `${decision.approver.type}\0${decision.approver.id}`;
		if (seen.has(key)) return MALFORMED;
		seen.add(key);
		decisions.push(decision);
	}
	const ledger: GovernanceFoundationOutcome[] = [];
	const outcomeKeys = new Set<string>();
	for (const row of input.outcomes) {
		const outcome = outcomeFrom(row);
		if (
			!outcome ||
			outcome.tenantId !== tenantId ||
			outcome.executionKey !== executionKey ||
			outcome.requestId !== requestId ||
			outcome.payloadDigest !== captured.digest
		)
			return MALFORMED;
		const key = `${outcome.attempt}\0${outcome.kind}`;
		if (outcomeKeys.has(key)) return MALFORMED;
		outcomeKeys.add(key);
		ledger.push(outcome);
	}
	const attempt = attemptFor(status, ledger);
	if (attempt === undefined) return MALFORMED;
	let ownerConsent: GovernanceFoundationRequest["ownerConsent"] = null;
	if (input.consent !== null && input.consent !== undefined) {
		const consent = reconstructGovernanceFoundationOwnerConsent(input.consent);
		if (!consent.ok) return MALFORMED;
		ownerConsent = consent.consent;
	}
	const request = Object.freeze({
		tenantId,
		requestId,
		requester,
		payload: captured.payload,
		payloadDigest: captured.digest,
		policyRolePair: pair,
		threshold,
		deadline,
		restoreEpoch,
		state: status,
		revision,
		decisions: Object.freeze(decisions),
		execution: Object.freeze({ executionKey, attempt }),
		refusal,
		ownerConsent,
	});
	return Object.freeze({ ok: true, request, ledger: Object.freeze(ledger) });
}

/**
 * The `prior.membershipId` of a governed `changeRole` or `revokeMember`: the SHA-256 hex digest of
 * the target's canonical `{ id, type }`. It depends only on the subject, never on stored state.
 */
export function governanceMembershipWitnessId(subject: {
	readonly type: string;
	readonly id: string;
}): string {
	return createHash("sha256")
		.update(canonicalGovernanceFoundationJson({ type: subject.type, id: subject.id }), "utf8")
		.digest("hex");
}

export function governanceFoundationRequestInsert(
	request: GovernanceFoundationRequest,
): GovernanceFoundationRequestInsert | undefined {
	const execution = request.execution;
	if (!execution) return undefined;
	return Object.freeze({
		tenant_id: request.tenantId,
		request_id: request.requestId,
		requester_type: request.requester.type,
		requester_id: request.requester.id,
		command: request.payload.command,
		payload_json: canonicalGovernanceFoundationJson(request.payload),
		payload_digest: request.payloadDigest,
		resource_type: request.payload.resource.type,
		resource_id: request.payload.resource.id,
		resource_incarnation: request.payload.resource.incarnation,
		prior_witness_json: canonicalGovernanceFoundationJson(request.payload.prior),
		policy_revision: request.policyRolePair.policyRevision,
		tenant_role_revision: request.policyRolePair.tenantRoleRevision,
		governance_rule_id: request.policyRolePair.governanceRuleId,
		governance_rule_revision: request.policyRolePair.governanceRuleRevision,
		threshold: request.threshold,
		deadline: request.deadline,
		restore_epoch: request.restoreEpoch,
		execution_key: execution.executionKey,
	});
}

export function governanceFoundationApprovalInsert(
	decision: GovernanceFoundationDecisionRecord,
): GovernanceFoundationApprovalInsert {
	return Object.freeze({
		tenant_id: decision.tenantId,
		request_id: decision.requestId,
		approver_type: decision.approver.type,
		approver_id: decision.approver.id,
		decision: decision.decision,
		payload_digest: decision.payloadDigest,
		policy_revision: decision.policyRolePair.policyRevision,
		tenant_role_revision: decision.policyRolePair.tenantRoleRevision,
		governance_rule_id: decision.policyRolePair.governanceRuleId,
		governance_rule_revision: decision.policyRolePair.governanceRuleRevision,
		principal_digest: decision.principalDigest,
	});
}

export function governanceFoundationConsentInsert(
	request: GovernanceFoundationRequest,
): GovernanceFoundationConsentInsert | undefined {
	const consent = request.ownerConsent;
	if (!consent) return undefined;
	return Object.freeze({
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
	});
}

export function governanceFoundationOutcomeInsert(
	outcome: GovernanceFoundationOutcome,
): GovernanceFoundationOutcomeInsert {
	return Object.freeze({
		tenant_id: outcome.tenantId,
		execution_key: outcome.executionKey,
		attempt: outcome.attempt,
		kind: outcome.kind,
		request_id: outcome.requestId,
		payload_digest: outcome.payloadDigest,
	});
}
