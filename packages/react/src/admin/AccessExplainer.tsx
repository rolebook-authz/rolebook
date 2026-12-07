import type { HttpInspectionResult } from "@rolebook/client";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import type { AdminFormatter, AdminMessageKey, AdminMessages } from "./messages.js";
import { list, record, ref, text } from "./parse.js";
import { Failure, invoke, refLabel, Time, useAdminText, useGeneration } from "./shared.js";
import type { AccessExplainRequest, AccessExplainTransport, AdminRef } from "./types.js";

export interface AccessExplainerProps {
	readonly transport: AccessExplainTransport;
	readonly request: AccessExplainRequest;
	readonly messages?: Partial<AdminMessages>;
}

type Envelope = Extract<HttpInspectionResult, { readonly ok: true }>["explanation"];
type Decision = Envelope["decision"];
type TraceEntry = Decision["trace"][number];
type Condition = TraceEntry["details"]["condition"];
type ConditionNode = Extract<Condition, { readonly status: "evaluated" }>["tree"] & object;

const FAILURES = [
	"INVALID_REQUEST",
	"NOT_FOUND_OR_DENIED",
	"RATE_LIMITED",
	"INSPECTION_UNAVAILABLE",
];
const DECISION_CODES = [
	"ALLOWED",
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
	"EXPLICIT_DENY",
	"NOT_GRANTED",
];
const RULE_REASONS = [
	"PERMISSION_MISMATCH",
	"FIELD_MISMATCH",
	"CONDITION_FALSE",
	"CONDITION_UNKNOWN_ALLOW",
	"CONDITION_UNKNOWN_DENY",
	"MATCHED",
];
const LEAF_REASONS = [
	"SATISFIED",
	"UNSATISFIED",
	"MISSING_FACT",
	"MISSING_OPERAND_FACT",
	"UNSUPPORTED_OPERANDS",
];
const LOGICAL_OPERATORS = ["all", "any", "none", "not"];
/** The deepest condition tree read; deeper is unreadable (the server bounds it at 64 too). */
const MAX_DEPTH = 64;

const among = (allowed: readonly string[], value: unknown): value is string =>
	typeof value === "string" && allowed.includes(value);
const effect = (value: unknown): value is "allow" | "deny" => value === "allow" || value === "deny";
const triState = (value: unknown): value is boolean | "unknown" =>
	typeof value === "boolean" || value === "unknown";

function optionalRef(value: unknown): AdminRef | undefined | false {
	return value === undefined ? undefined : (ref(value) ?? false);
}

function conditionNode(value: unknown, depth: number): ConditionNode | undefined {
	const fields = record(value);
	if (fields === undefined || depth > MAX_DEPTH) return undefined;
	const path = text(fields.path);
	if (path === undefined || !triState(fields.result)) return undefined;
	if (fields.kind === "leaf") {
		const operator = text(fields.operator);
		const fact = text(fields.fact);
		const operandFact = fields.operandFact;
		const operandEvaluated = fields.operandEvaluated;
		if (
			operator === undefined ||
			fact === undefined ||
			!among(LEAF_REASONS, fields.reasonCode) ||
			(operandFact !== undefined && text(operandFact) === undefined) ||
			(operandEvaluated !== undefined && typeof operandEvaluated !== "boolean")
		)
			return undefined;
		return {
			kind: "leaf",
			path,
			operator,
			fact,
			...(operandFact === undefined ? {} : { operandFact }),
			...(operandEvaluated === undefined ? {} : { operandEvaluated }),
			result: fields.result,
			reasonCode: fields.reasonCode,
		} as ConditionNode;
	}
	if (fields.kind !== "logical" || !among(LOGICAL_OPERATORS, fields.operator)) return undefined;
	const children = list(fields.children, (child) => conditionNode(child, depth + 1));
	const skipped = fields.skippedChildren;
	if (
		children === undefined ||
		!Number.isSafeInteger(skipped) ||
		(skipped as number) < 0 ||
		typeof fields.childrenTruncated !== "boolean"
	)
		return undefined;
	return {
		kind: "logical",
		path,
		operator: fields.operator,
		result: fields.result,
		children,
		skippedChildren: skipped,
		childrenTruncated: fields.childrenTruncated,
	} as ConditionNode;
}

function condition(value: unknown): Condition | undefined {
	const fields = record(value);
	if (fields?.status === "absent") return { status: "absent" };
	if (fields?.status === "not_evaluated")
		return among(["PERMISSION_MISMATCH", "FIELD_MISMATCH"], fields.reasonCode)
			? ({ status: "not_evaluated", reasonCode: fields.reasonCode } as Condition)
			: undefined;
	if (fields?.status !== "evaluated" || !triState(fields.result)) return undefined;
	if (typeof fields.truncated !== "boolean") return undefined;
	const tree = fields.tree === undefined ? undefined : conditionNode(fields.tree, 0);
	if (fields.tree !== undefined && tree === undefined) return undefined;
	return {
		status: "evaluated",
		result: fields.result,
		...(tree === undefined ? {} : { tree }),
		truncated: fields.truncated,
	} as Condition;
}

function traceEntry(value: unknown): TraceEntry | undefined {
	const fields = record(value);
	const details = record(fields?.details);
	const role = text(fields?.role);
	const permission = text(fields?.permission);
	const via = optionalRef(fields?.via);
	const ruleId = text(details?.ruleId);
	const cond = condition(details?.condition);
	if (
		fields === undefined ||
		(fields.outcome !== "matched" && fields.outcome !== "not_matched") ||
		!effect(fields.effect) ||
		role === undefined ||
		permission === undefined ||
		via === false ||
		ruleId === undefined ||
		!among(RULE_REASONS, details?.reasonCode) ||
		cond === undefined
	)
		return undefined;
	return {
		outcome: fields.outcome,
		effect: fields.effect,
		role,
		permission,
		...(via === undefined ? {} : { via }),
		details: { ruleId, reasonCode: details.reasonCode, condition: cond },
	} as TraceEntry;
}

function decision(value: unknown): Decision | undefined {
	const fields = record(value);
	const permission = text(fields?.permission);
	const trace = list(fields?.trace, traceEntry);
	if (
		fields === undefined ||
		typeof fields.allowed !== "boolean" ||
		!among(DECISION_CODES, fields.code) ||
		permission === undefined ||
		trace === undefined ||
		typeof fields.traceTruncated !== "boolean" ||
		typeof fields.conditionTraceTruncated !== "boolean"
	)
		return undefined;
	let matched: Decision["matched"];
	if (fields.matched !== undefined) {
		const raw = record(fields.matched);
		const role = text(raw?.role);
		const rulePermission = text(raw?.permission);
		const via = optionalRef(raw?.via);
		if (!effect(raw?.effect) || role === undefined || rulePermission === undefined || via === false)
			return undefined;
		matched = {
			effect: raw.effect,
			role,
			permission: rulePermission,
			...(via === undefined ? {} : { via }),
		};
	}
	// Outcome, code and deciding rule must agree, or the explanation is not shown at all.
	if (fields.allowed !== (fields.code === "ALLOWED")) return undefined;
	if (fields.code === "ALLOWED" && matched?.effect !== "allow") return undefined;
	if (fields.code === "EXPLICIT_DENY" && matched?.effect !== "deny") return undefined;
	if (fields.code !== "ALLOWED" && fields.code !== "EXPLICIT_DENY" && matched !== undefined)
		return undefined;
	return {
		allowed: fields.allowed,
		code: fields.code,
		permission,
		...(matched === undefined ? {} : { matched }),
		trace,
		traceTruncated: fields.traceTruncated,
		conditionTraceTruncated: fields.conditionTraceTruncated,
	} as Decision;
}

/** A readable explanation, a fixed failure code, or `undefined`. */
function readExplanation(
	value: unknown,
): { readonly envelope: Envelope } | { readonly failure: string } | undefined {
	const fields = record(value);
	if (fields?.ok === false)
		return among(FAILURES, fields.code) ? { failure: fields.code } : undefined;
	if (fields?.ok !== true || fields.code !== "EXPLAINED") return undefined;
	const raw = record(fields.explanation);
	if (raw === undefined) return undefined;
	const inspectionId = text(raw.inspectionId);
	const resource = ref(raw.resource);
	const target = ref(raw.target);
	const action = text(raw.action);
	const sharingRevision = text(raw.sharingRevision);
	const policyDigest = text(raw.policyDigest);
	const field = raw.field;
	const policyVersion = raw.policyVersion;
	const evaluatedAt = raw.evaluatedAt;
	const decided = decision(raw.decision);
	if (
		raw.schema !== "rolebook-inspection" ||
		raw.version !== 1 ||
		raw.mode !== "current-state" ||
		raw.redactionVersion !== 1 ||
		inspectionId === undefined ||
		resource === undefined ||
		target === undefined ||
		action === undefined ||
		sharingRevision === undefined ||
		policyDigest === undefined ||
		typeof evaluatedAt !== "number" ||
		!(Math.abs(evaluatedAt) <= 8.64e15) ||
		(field !== undefined && text(field) === undefined) ||
		(policyVersion !== undefined && text(policyVersion) === undefined) ||
		decided === undefined
	)
		return undefined;
	return {
		envelope: {
			schema: "rolebook-inspection",
			version: 1,
			inspectionId,
			mode: "current-state",
			evaluatedAt,
			resource,
			target,
			action,
			...(field === undefined ? {} : { field: field as string }),
			sharingRevision,
			...(policyVersion === undefined ? {} : { policyVersion: policyVersion as string }),
			policyDigest,
			redactionVersion: 1,
			capture: { consistency: "captured-inputs" },
			decision: decided,
		},
	};
}

type State =
	| { readonly kind: "loading" }
	| { readonly kind: "failed"; readonly key: AdminMessageKey }
	| { readonly kind: "ready"; readonly envelope: Envelope };

/**
 * A structured `sharing.explain` trace: the outcome and decision code, the deciding rule, every
 * rule considered with its condition tree, and the provenance of the answer (resource, subject,
 * the group a rule came through, sharing revision, policy version and digest, evaluation time).
 *
 * UI only: an explanation describes one past evaluation and is never a permission. The server
 * authorizes the inspection. A fixed failure, a transport error and an answer that does not read
 * as a consistent explanation each render an explicit error, never a partial trace.
 */
export function AccessExplainer(props: AccessExplainerProps): ReactNode {
	const t = useAdminText(props.messages);
	const { transport } = props;
	const headingId = useId();
	const [state, setState] = useState<State>({ kind: "loading" });
	const next = useGeneration();
	const requestKey = JSON.stringify([
		props.request.resource.type,
		props.request.resource.id,
		props.request.action,
		props.request.subject?.type ?? null,
		props.request.subject?.id ?? null,
		props.request.field ?? null,
	]);

	const load = useCallback(() => {
		const live = next();
		setState({ kind: "loading" });
		const [resourceType, resourceId, action, subjectType, subjectId, field] = JSON.parse(
			requestKey,
		) as [string, string, string, string | null, string | null, string | null];
		const input: AccessExplainRequest = {
			resource: { type: resourceType, id: resourceId },
			action,
			...(subjectType === null || subjectId === null
				? {}
				: { subject: { type: subjectType, id: subjectId } }),
			...(field === null ? {} : { field }),
		};
		invoke(() => transport.explain(input)).then(
			(answer) => {
				if (!live()) return;
				const read = readExplanation(answer);
				if (read === undefined) setState({ kind: "failed", key: "admin.malformed" });
				else if ("failure" in read)
					setState({ kind: "failed", key: `explain.failure.${read.failure}` as AdminMessageKey });
				else setState({ kind: "ready", envelope: read.envelope });
			},
			() => {
				if (live()) setState({ kind: "failed", key: "admin.unavailable" });
			},
		);
	}, [transport, requestKey, next]);

	useEffect(load, [load]);

	return (
		<section
			aria-labelledby={headingId}
			aria-busy={state.kind === "loading"}
			data-rolebook-access-explainer=""
		>
			<h2 id={headingId}>{t("explain.title")}</h2>
			{state.kind === "loading" ? <output>{t("admin.loading")}</output> : null}
			{state.kind === "failed" ? (
				<Failure text={t(state.key)} retry={load} retryLabel={t("admin.retry")} />
			) : null}
			{state.kind === "ready" ? <Explanation envelope={state.envelope} t={t} /> : null}
		</section>
	);
}

function Explanation(props: {
	readonly envelope: Envelope;
	readonly t: AdminFormatter;
}): ReactNode {
	const { envelope, t } = props;
	const { decision: decided } = envelope;
	const provenanceId = useId();
	const rulesId = useId();
	const via = (value: AdminRef | undefined) =>
		value === undefined ? t("explain.direct") : t("explain.via", { via: refLabel(value) });
	return (
		<>
			<dl data-rolebook-explain-outcome="">
				<dt>{t("explain.outcome")}</dt>
				<dd data-allowed={String(decided.allowed)}>
					<strong>{decided.allowed ? t("explain.allowed") : t("explain.denied")}</strong>
				</dd>
				<dt>{t("explain.code")}</dt>
				<dd>
					<code>{decided.code}</code>
				</dd>
				<dt>{t("explain.matched")}</dt>
				<dd>
					{decided.matched === undefined
						? t("explain.noMatch")
						: `${t("explain.rule", {
								outcome: t("explain.rule.matched"),
								effect: decided.matched.effect,
								permission: decided.matched.permission,
								role: decided.matched.role,
							})} (${via(decided.matched.via)})`}
				</dd>
			</dl>
			<h3 id={provenanceId}>{t("explain.provenance")}</h3>
			<dl aria-labelledby={provenanceId}>
				<dt>{t("explain.resource")}</dt>
				<dd>{refLabel(envelope.resource)}</dd>
				<dt>{t("explain.target")}</dt>
				<dd>{refLabel(envelope.target)}</dd>
				<dt>{t("explain.action")}</dt>
				<dd>{envelope.action}</dd>
				{envelope.field === undefined ? null : (
					<>
						<dt>{t("explain.field")}</dt>
						<dd>{envelope.field}</dd>
					</>
				)}
				<dt>{t("explain.sharingRevision")}</dt>
				<dd>{envelope.sharingRevision}</dd>
				{envelope.policyVersion === undefined ? null : (
					<>
						<dt>{t("explain.policyVersion")}</dt>
						<dd>{envelope.policyVersion}</dd>
					</>
				)}
				<dt>{t("explain.policyDigest")}</dt>
				<dd>
					<code>{envelope.policyDigest}</code>
				</dd>
				<dt>{t("explain.evaluatedAt")}</dt>
				<dd>
					<Time ms={envelope.evaluatedAt} />
				</dd>
				<dt>{t("explain.inspectionId")}</dt>
				<dd>
					<code>{envelope.inspectionId}</code>
				</dd>
			</dl>
			<h3 id={rulesId}>{t("explain.rules")}</h3>
			<ol aria-labelledby={rulesId} data-rolebook-explain-trace="">
				{decided.trace.map((entry, index) => (
					// Trace order is the evaluation order; rule IDs are not guaranteed unique.
					<li key={index} data-outcome={entry.outcome}>
						<p>
							{t("explain.rule", {
								outcome:
									entry.outcome === "matched"
										? t("explain.rule.matched")
										: t("explain.rule.notMatched"),
								effect: entry.effect,
								permission: entry.permission,
								role: entry.role,
							})}{" "}
							({via(entry.via)})
						</p>
						<p>
							{t("explain.ruleId", {
								ruleId: entry.details.ruleId,
								reasonCode: entry.details.reasonCode,
							})}
						</p>
						<ConditionView condition={entry.details.condition} t={t} />
					</li>
				))}
			</ol>
			{decided.traceTruncated ? <p>{t("explain.traceTruncated")}</p> : null}
			{decided.conditionTraceTruncated ? <p>{t("explain.conditionTraceTruncated")}</p> : null}
		</>
	);
}

function ConditionView(props: {
	readonly condition: Condition;
	readonly t: AdminFormatter;
}): ReactNode {
	const { condition: shown, t } = props;
	if (shown.status === "absent") return <p>{t("explain.condition.absent")}</p>;
	if (shown.status === "not_evaluated")
		return <p>{t("explain.condition.notEvaluated", { reasonCode: shown.reasonCode })}</p>;
	return (
		<>
			<p>{t("explain.condition.evaluated", { result: String(shown.result) })}</p>
			{shown.tree === undefined ? null : (
				<ul data-rolebook-explain-condition="">
					<NodeView node={shown.tree} t={t} />
				</ul>
			)}
			{shown.truncated ? <p>{t("explain.condition.truncated")}</p> : null}
		</>
	);
}

function NodeView(props: { readonly node: ConditionNode; readonly t: AdminFormatter }): ReactNode {
	const { node, t } = props;
	if (node.kind === "leaf")
		return (
			<li data-result={String(node.result)}>
				{t("explain.node.leaf", {
					path: node.path,
					fact: node.fact,
					operator:
						node.operandFact === undefined ? node.operator : `${node.operator} ${node.operandFact}`,
					result: String(node.result),
					reasonCode: node.reasonCode,
				})}
			</li>
		);
	return (
		<li data-result={String(node.result)}>
			{t("explain.node.logical", {
				path: node.path,
				operator: node.operator,
				result: String(node.result),
			})}
			{node.children.length === 0 ? null : (
				<ul>
					{node.children.map((child, index) => (
						<NodeView key={index} node={child} t={t} />
					))}
				</ul>
			)}
			{node.skippedChildren > 0 || node.childrenTruncated ? (
				<p>{t("explain.node.skipped", { count: node.skippedChildren })}</p>
			) : null}
		</li>
	);
}
