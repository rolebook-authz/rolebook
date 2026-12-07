import {
	createDecisionEvent,
	type DecisionEvent,
	type DecisionEventSink,
	type DecisionSurface,
} from "./decision-event.js";
import { resourceRef, snapshot } from "./internal/input.js";
import type { AuthorizationDecision, ResourceRef } from "./types.js";

export interface DecisionTelemetryOptions<Request = void> {
	readonly sink: DecisionEventSink;
	readonly allowlistedAttributes?: (request: Request) => DecisionEvent["allowlistedAttributes"];
	readonly tenant: string | ((request: Request) => string);
	readonly actor?: (request: Request) => ResourceRef;
}
export interface DecisionTelemetryMetrics {
	readonly droppedCount: number;
	readonly errorCount: number;
	readonly unattributedDenialCount: number;
}
export type DecisionObserver = (
	decision: AuthorizationDecision,
	subject: ResourceRef | undefined,
	resource: ResourceRef | undefined,
	operation: string,
	field: string | undefined,
) => void;
export function telemetry<Request>(
	config: DecisionTelemetryOptions<Request>,
	surface: DecisionSurface,
) {
	const { tenant, actor, sink, allowlistedAttributes } = config;
	if (
		typeof tenant !== "function" &&
		!(typeof tenant === "string" && tenant.length > 0 && tenant.length <= 128)
	)
		throw new TypeError("Invalid decision tenant");
	if (typeof sink?.append !== "function" || (actor !== undefined && typeof actor !== "function"))
		throw new TypeError("Invalid decision telemetry");
	if (allowlistedAttributes !== undefined && typeof allowlistedAttributes !== "function")
		throw new TypeError("Invalid attribute resolver");
	const append = sink.append.bind(sink);
	let errorCount = 0,
		unattributedDenialCount = 0;
	const metrics = Object.freeze({
		get errorCount() {
			return errorCount;
		},
		get droppedCount() {
			return errorCount + unattributedDenialCount;
		},
		get unattributedDenialCount() {
			return unattributedDenialCount;
		},
	});
	return {
		metrics,
		forRequest(request: Request): DecisionObserver {
			return (decision, subject, resource, operation, field) => {
				try {
					const tenantId = typeof tenant === "function" ? tenant(request) : tenant;
					if (typeof tenantId !== "string" || !tenantId.length || tenantId.length > 128)
						throw new TypeError();
					const identity = actor ? snapshot(actor(request)) : subject;
					if (actor && !resourceRef(identity)) throw new TypeError();
					if (!identity) {
						unattributedDenialCount++;
						return;
					}
					const who = identity as ResourceRef;
					const matched = decision.matched;
					const attributes = allowlistedAttributes?.(request);
					const event = createDecisionEvent({
						surface,
						...(attributes !== undefined && { allowlistedAttributes: attributes }),
						tenantId,
						actor: { type: who.type, id: who.id },
						...(subject &&
							(subject.type !== who.type || subject.id !== who.id) && {
								subject: { type: subject.type, id: subject.id },
							}),
						guarantee: "best-effort",
						evaluatedAt: Date.now(),
						operation,
						...(resource && { resource }),
						...(field && { field }),
						outcome: decision.allowed ? "allowed" : "denied",
						code: decision.code,
						...(decision.policyVersion && { policyVersion: decision.policyVersion }),
						...(matched && {
							matched: {
								role: matched.role,
								effect: matched.effect,
								...(matched.via && { via: matched.via }),
							},
						}),
					});
					void Promise.resolve(append(event, { signal: new AbortController().signal })).catch(
						() => {
							errorCount++;
						},
					);
				} catch {
					errorCount++;
				}
			};
		},
	};
}
