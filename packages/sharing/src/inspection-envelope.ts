/**
 * The redacted wire form of one inspection: the target decision projected from the single Core
 * explanation, the envelope around it, and the minimal audit event. Every object is built here
 * from an exact key list and frozen as it is built, so no `reason` text, `where` literal, field
 * pattern, attribute bag, context, or assignment list can pass through by accident.
 */
import type {
	ConditionTraceNode,
	DecisionCode,
	DecisionExplanation,
	DecisionTraceDetails,
	DecisionTraceEntry,
	MatchedRule,
	ResourceRef,
	RuleConditionTrace,
} from "@rolebook/core";
import type { InspectionRequest } from "./inspection-capture.js";
import type {
	InspectionAuditEvent,
	InspectionDecision,
	InspectionEnvelope,
} from "./inspection-types.js";

/** Largest serialized `EXPLAINED` result, in UTF-8 bytes. */
export const MAX_INSPECTION_ENVELOPE_BYTES = 2 * 1024 * 1024;

/** The Core decision codes an explained, valid target binding can produce. */
const EXPLAINED_CODES: ReadonlySet<DecisionCode> = new Set([
	"ALLOWED",
	"EXPLICIT_DENY",
	"NOT_GRANTED",
]);

/** Thrown inside the projection only; any throw there means the explanation is unusable. */
const UNEXPECTED_EXPLANATION = Object.freeze(new Error("unexpected explanation shape"));

function unexpected(): never {
	throw UNEXPECTED_EXPLANATION;
}

function effectOf(value: unknown): "allow" | "deny" {
	return value === "allow" || value === "deny" ? value : unexpected();
}

function text(value: unknown): string {
	return typeof value === "string" ? value : unexpected();
}

function flag(value: unknown): boolean {
	return typeof value === "boolean" ? value : unexpected();
}

function viaOf(value: unknown): { readonly via?: ResourceRef } {
	if (value === undefined) return {};
	const { type, id } = value as ResourceRef;
	return { via: Object.freeze({ type: text(type), id: text(id) }) };
}

function copyNode(node: ConditionTraceNode): ConditionTraceNode {
	if (node.kind === "leaf") {
		return Object.freeze({
			kind: "leaf",
			path: text(node.path),
			operator: node.operator,
			fact: node.fact,
			...(node.operandFact === undefined ? {} : { operandFact: node.operandFact }),
			...(node.operandEvaluated === undefined
				? {}
				: { operandEvaluated: flag(node.operandEvaluated) }),
			result: node.result,
			reasonCode: node.reasonCode,
		});
	}
	if (node.kind !== "logical") unexpected();
	return Object.freeze({
		kind: "logical",
		path: text(node.path),
		operator: node.operator,
		result: node.result,
		children: Object.freeze(node.children.map(copyNode)),
		skippedChildren: node.skippedChildren,
		childrenTruncated: flag(node.childrenTruncated),
	});
}

function copyCondition(condition: RuleConditionTrace): RuleConditionTrace {
	switch (condition.status) {
		case "absent":
			return Object.freeze({ status: "absent" });
		case "not_evaluated":
			return Object.freeze({ status: "not_evaluated", reasonCode: condition.reasonCode });
		case "evaluated":
			return Object.freeze({
				status: "evaluated",
				result: condition.result,
				...(condition.tree === undefined ? {} : { tree: copyNode(condition.tree) }),
				truncated: flag(condition.truncated),
			});
		default:
			return unexpected();
	}
}

function copyDetails(details: DecisionTraceDetails | undefined): DecisionTraceDetails {
	if (details === undefined) unexpected();
	return Object.freeze({
		ruleId: text(details.ruleId),
		reasonCode: details.reasonCode,
		condition: copyCondition(details.condition),
	});
}

function copyEntry(entry: DecisionTraceEntry): InspectionDecision["trace"][number] {
	return Object.freeze({
		outcome:
			entry.outcome === "matched" || entry.outcome === "not_matched" ? entry.outcome : unexpected(),
		effect: effectOf(entry.effect),
		role: text(entry.role),
		permission: text(entry.permission),
		...viaOf(entry.via),
		details: copyDetails(entry.details),
	});
}

function copyMatched(matched: MatchedRule): NonNullable<InspectionDecision["matched"]> {
	return Object.freeze({
		effect: effectOf(matched.effect),
		role: text(matched.role),
		permission: text(matched.permission),
		...viaOf(matched.via),
	});
}

/**
 * Project the one target explanation onto the wire decision, or `undefined` when it is not a
 * valid explained decision: options Core did not accept, a code other than allowed, explicit deny
 * or not granted (an invalid binding is a fault, never a fabricated denial), a missing condition
 * record, or any shape this projection does not know.
 */
export function inspectionDecision(
	explanation: DecisionExplanation,
): InspectionDecision | undefined {
	try {
		const code = explanation.code;
		if (explanation.optionsRejected !== undefined || !EXPLAINED_CODES.has(code)) return undefined;
		const allowed = flag(explanation.allowed);
		if (allowed !== (code === "ALLOWED")) return undefined;
		const matched = explanation.matched;
		if ((matched === undefined) !== (code === "NOT_GRANTED")) return undefined;
		return Object.freeze({
			allowed,
			code,
			permission: text(explanation.permission),
			...(matched === undefined ? {} : { matched: copyMatched(matched) }),
			trace: Object.freeze(explanation.trace.map(copyEntry)),
			traceTruncated: flag(explanation.traceTruncated),
			conditionTraceTruncated: flag(explanation.conditionTraceTruncated),
		});
	} catch {
		return undefined;
	}
}

/** Everything an envelope or audit event records besides the decision. */
export interface InspectionFacts {
	readonly inspectionId: string;
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly request: InspectionRequest;
	readonly evaluatedAt: number;
	readonly sharingRevision: string;
	readonly policyVersion: string | undefined;
	readonly policyDigest: string;
}

/**
 * The frozen envelope, or `undefined` when the UTF-8 JSON of the `EXPLAINED` result carrying it
 * exceeds the 2 MiB ceiling. The budget
 * never changes the decision: an oversized explanation is simply not returned.
 */
export function inspectionEnvelope(
	facts: InspectionFacts,
	decision: InspectionDecision,
): InspectionEnvelope | undefined {
	const { request } = facts;
	const envelope: InspectionEnvelope = Object.freeze({
		schema: "rolebook-inspection",
		version: 1,
		inspectionId: facts.inspectionId,
		mode: "current-state",
		evaluatedAt: facts.evaluatedAt,
		resource: request.resource,
		target: request.target,
		action: request.action,
		...(request.field === undefined ? {} : { field: request.field }),
		sharingRevision: facts.sharingRevision,
		...(facts.policyVersion === undefined ? {} : { policyVersion: facts.policyVersion }),
		policyDigest: facts.policyDigest,
		redactionVersion: 1,
		capture: Object.freeze({ consistency: "captured-inputs" }),
		decision,
	});
	// Measure the whole successful result, so the ceiling holds for what is actually serialized.
	const json = JSON.stringify({ ok: true, code: "EXPLAINED", explanation: envelope });
	return Buffer.byteLength(json, "utf8") > MAX_INSPECTION_ENVELOPE_BYTES ? undefined : envelope;
}

/** The terminal outcome of an authorized inspection, as the audit event names it. */
export type InspectionOutcome =
	| { readonly outcome: "explained"; readonly envelope: InspectionEnvelope }
	| { readonly outcome: "target_unavailable" }
	| { readonly outcome: "unavailable" };

/** The exact audit event for one authorized attempt. */
export function inspectionAuditEvent(
	facts: InspectionFacts,
	result: InspectionOutcome,
): InspectionAuditEvent {
	const { request } = facts;
	return Object.freeze({
		schema: "rolebook-inspection-audit",
		version: 1,
		inspectionId: facts.inspectionId,
		tenantId: facts.tenantId,
		actor: facts.actor,
		resource: request.resource,
		target: request.target,
		action: request.action,
		...(request.field === undefined ? {} : { field: request.field }),
		evaluatedAt: facts.evaluatedAt,
		outcome: result.outcome,
		...(result.outcome === "explained"
			? {
					allowed: result.envelope.decision.allowed,
					decisionCode: result.envelope.decision.code,
				}
			: {}),
		policyDigest: facts.policyDigest,
		redactionVersion: 1,
	});
}
