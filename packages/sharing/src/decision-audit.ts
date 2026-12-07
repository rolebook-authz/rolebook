import {
	createDecisionEvent,
	type DecisionEventSink,
	type DecisionEvent,
	type DecisionEventCode,
} from "@rolebook/core";
import type { SharingAccess } from "./access.js";
import { SAFE_NAME } from "./define.js";
import { AuditUnavailableError, PolicyUnavailableError } from "./errors.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import type { ResourceKey, TenantContext, SharingDecision, SharingClock } from "./types.js";

export interface DecisionAuditOptions {
	readonly mode: "strict" | "best-effort";
	readonly sink: DecisionEventSink;
	readonly deadlineMs?: number;
	readonly allowlistedAttributes?: (
		context: TenantContext,
	) => DecisionEvent["allowlistedAttributes"];
}
export function captureDecisionAudit(options: DecisionAuditOptions | undefined) {
	if (options === undefined) return undefined;
	const { mode, sink, allowlistedAttributes, deadlineMs = 5000 } = options;
	if (
		(mode !== "strict" && mode !== "best-effort") ||
		typeof sink?.append !== "function" ||
		!Number.isInteger(deadlineMs) ||
		deadlineMs < 1 ||
		deadlineMs > 30000
	)
		throw new TypeError("Invalid decisionAudit options");
	if (allowlistedAttributes !== undefined && typeof allowlistedAttributes !== "function")
		throw new TypeError("Invalid attribute resolver");
	let errorCount = 0;
	return Object.freeze({
		mode,
		append: sink.append.bind(sink),
		deadlineMs,
		allowlistedAttributes,
		metrics: Object.freeze({
			get errorCount() {
				return errorCount;
			},
		}),
		failed() {
			errorCount++;
		},
	});
}
export type DecisionAudit = NonNullable<ReturnType<typeof captureDecisionAudit>>;
export async function auditedAuthorization(
	audit: DecisionAudit,
	clock: SharingClock,
	context: TenantContext,
	resource: ResourceKey | undefined,
	action: unknown,
	run: (evidence: { evaluatedAt?: number }) => Promise<SharingDecision>,
	identity: () => SharingAccess | undefined,
) {
	const evidence: { evaluatedAt?: number } = {};
	async function record(
		code: DecisionEventCode,
		outcome: "allowed" | "denied" | "unavailable",
		decision?: SharingDecision,
	) {
		const access = identity();
		const version = access?.policyVersion ?? access?.policy.version;
		const digest = access?.compiledRuntime?.activeDigest;
		const matched = decision?.decision?.matched;
		const attributes = audit.allowlistedAttributes?.(context);
		const event = createDecisionEvent({
			...(attributes !== undefined && { allowlistedAttributes: attributes }),
			tenantId: context.tenantId,
			actor: context.actor,
			surface: "sharing.authorize",
			guarantee: audit.mode,
			evaluatedAt: evidence.evaluatedAt ?? clock.now().getTime(),
			operation: typeof action === "string" && SAFE_NAME.test(action) ? action : "",
			...(resource && { resource }),
			...(version && { policyVersion: version }),
			...(digest && { policyDigest: digest }),
			...(matched && {
				matched: {
					role: matched.role,
					effect: matched.effect,
					...(matched.via && { via: matched.via }),
				},
			}),
			code,
			outcome,
		});
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const expired = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(new AuditUnavailableError());
				}, audit.deadlineMs);
			});
			await Promise.race([expired, audit.append(event, { signal: controller.signal })]);
		} finally {
			clearTimeout(timer);
		}
	}
	let decision: SharingDecision;
	try {
		decision = await run(evidence);
	} catch (error) {
		const code =
			error instanceof PolicyUnavailableError
				? "POLICY_UNAVAILABLE"
				: error instanceof HierarchyUnavailableError
					? "HIERARCHY_UNAVAILABLE"
					: undefined;
		if (code) {
			const pending = record(code, "unavailable").catch(audit.failed);
			if (audit.mode === "strict") await pending;
		}
		throw error;
	}
	const pending = record(decision.code, decision.allowed ? "allowed" : "denied", decision);
	if (audit.mode === "strict") {
		try {
			await pending;
		} catch {
			audit.failed();
			throw new AuditUnavailableError();
		}
	} else void pending.catch(audit.failed);
	return decision;
}
