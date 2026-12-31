import type { ResourceRef } from "./types.js";

const coreDenied = [
	"EXPLICIT_DENY",
	"NOT_GRANTED",
	"INVALID_ASSIGNMENT",
	"INVALID_REQUEST",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
	"INVALID_SUBJECT",
] as const;
const core = { allowed: ["ALLOWED"], denied: coreDenied, unavailable: [] } as const;
const writes = {
	allowed: ["APPLIED", "ALREADY_APPLIED"],
	denied: [
		"REFUSED",
		"NOT_FOUND_OR_DENIED",
		"FORBIDDEN",
		"NOT_TENANT_MEMBER",
		"ROLE_NOT_ALLOWED",
		"SELF_PROMOTION",
		"OWNER_TRANSFER_REQUIRED",
		"GROUP_CANNOT_OWN",
		"MEMBER_ALREADY_EXISTS",
		"INVITATION_EXPIRED",
		"INVITATION_RECIPIENT_INVALID",
		"INVITATION_UNAVAILABLE",
		"INVITATION_RECIPIENT_MISMATCH",
		"MEMBERSHIP_EXPIRY_INVALID",
		"CONFLICT",
		"SHARING_REVISION_CHANGED",
		"POLICY_GENERATION_CHANGED",
		"TENANT_ROLES_CHANGED",
		"INHERITED_SCOPE_UNSUPPORTED",
		"GOVERNANCE_REQUIRED",
	],
	unavailable: [
		"UNAVAILABLE",
		"POLICY_UNAVAILABLE",
		"HIERARCHY_UNAVAILABLE",
		"DELEGATION_UNAVAILABLE",
	],
} as const;
const codes = {
	core,
	"middleware.hono": core,
	"middleware.fastify": core,
	"middleware.express": core,
	"decision-service": {
		...core,
		unavailable: [
			"SUBJECT_OR_RESOURCE_UNAVAILABLE",
			"AUTHORITY_UNAVAILABLE",
			"AUTHORITY_INVALID",
			"SCOPE_BUSY",
			"DEADLINE_EXCEEDED",
			"INTERNAL_FAULT",
			"CONFIGURATION_CHANGED",
			"SERVICE_BUSY",
			"CLOCK_UNAVAILABLE",
		],
	},
	"sharing.authorize": {
		allowed: ["ALLOWED"],
		denied: ["NOT_FOUND_OR_DENIED", "FORBIDDEN"],
		unavailable: ["HIERARCHY_UNAVAILABLE", "POLICY_UNAVAILABLE"],
	},
	"sharing.checkDelegated": {
		allowed: ["ALLOWED"],
		denied: ["REFUSED"],
		unavailable: ["UNAVAILABLE"],
	},
	"sharing.execute": writes,
	"sharing.protectedWrite": writes,
} as const;
export type DecisionSurface =
	| "core"
	| "middleware.hono"
	| "middleware.fastify"
	| "middleware.express"
	| "decision-service"
	| "sharing.authorize"
	| "sharing.checkDelegated"
	| "sharing.execute"
	| "sharing.protectedWrite";
export type DecisionOutcome = "allowed" | "denied" | "unavailable";
export type DecisionDeliveryGuarantee = "strict" | "best-effort";
export type DecisionEventCode =
	| "EXPLICIT_DENY"
	| "NOT_GRANTED"
	| "INVALID_ASSIGNMENT"
	| "INVALID_REQUEST"
	| "UNKNOWN_ROLE"
	| "RESOURCE_MISMATCH"
	| "INVALID_SUBJECT"
	| "ALLOWED"
	| "APPLIED"
	| "ALREADY_APPLIED"
	| "REFUSED"
	| "NOT_FOUND_OR_DENIED"
	| "FORBIDDEN"
	| "NOT_TENANT_MEMBER"
	| "ROLE_NOT_ALLOWED"
	| "SELF_PROMOTION"
	| "OWNER_TRANSFER_REQUIRED"
	| "GROUP_CANNOT_OWN"
	| "MEMBER_ALREADY_EXISTS"
	| "INVITATION_EXPIRED"
	| "INVITATION_RECIPIENT_INVALID"
	| "INVITATION_UNAVAILABLE"
	| "INVITATION_RECIPIENT_MISMATCH"
	| "MEMBERSHIP_EXPIRY_INVALID"
	| "CONFLICT"
	| "SHARING_REVISION_CHANGED"
	| "POLICY_GENERATION_CHANGED"
	| "TENANT_ROLES_CHANGED"
	| "INHERITED_SCOPE_UNSUPPORTED"
	| "GOVERNANCE_REQUIRED"
	| "UNAVAILABLE"
	| "POLICY_UNAVAILABLE"
	| "HIERARCHY_UNAVAILABLE"
	| "DELEGATION_UNAVAILABLE"
	| "SUBJECT_OR_RESOURCE_UNAVAILABLE"
	| "AUTHORITY_UNAVAILABLE"
	| "AUTHORITY_INVALID"
	| "SCOPE_BUSY"
	| "DEADLINE_EXCEEDED"
	| "INTERNAL_FAULT"
	| "CONFIGURATION_CHANGED"
	| "SERVICE_BUSY"
	| "CLOCK_UNAVAILABLE";
export interface DecisionEvent {
	readonly schema: "rolebook/decision-event/v1";
	readonly version: 1;
	readonly redactionVersion: 1;
	readonly decisionId: string;
	readonly tenantId: string;
	readonly evaluatedAt: number;
	readonly surface: DecisionSurface;
	readonly guarantee: DecisionDeliveryGuarantee;
	readonly actor: ResourceRef;
	readonly credentialId?: string;
	readonly subject?: ResourceRef;
	readonly delegationChain?: readonly {
		readonly grantId: string;
		readonly incarnation: string;
		readonly revision: number;
	}[];
	readonly operation: string;
	readonly field?: string;
	readonly resource?: ResourceRef;
	readonly policyVersion?: string;
	readonly policyDigest?: string;
	readonly outcome: DecisionOutcome;
	readonly code: DecisionEventCode;
	readonly matched?: {
		readonly effect: "allow" | "deny";
		readonly role: string;
		readonly ruleId?: string;
		readonly via?: ResourceRef;
	};
	readonly allowlistedAttributes?: Readonly<Record<string, string | number | boolean | null>>;
}
export interface DecisionEventSink {
	append(event: DecisionEvent, options: { readonly signal: AbortSignal }): void | Promise<void>;
}
export function validDecisionCode(
	surface: DecisionSurface,
	outcome: DecisionOutcome,
	code: string,
): boolean {
	return (
		typeof surface === "string" &&
		typeof outcome === "string" &&
		typeof code === "string" &&
		Object.hasOwn(codes, surface) &&
		Object.hasOwn(codes[surface], outcome) &&
		(codes[surface][outcome] as readonly string[]).includes(code)
	);
}
/** Copy own JSON data once. Charge repeated subtrees against the same budget before serializing. */
function captureEvent(input: unknown): unknown {
	let budget = 8192;
	function copy(value: unknown, depth: number): unknown {
		check(depth <= 4 && --budget >= 0);
		if (typeof value === "string") {
			budget -= value.length;
			check(budget >= 0);
			return value;
		}
		if (
			value === null ||
			typeof value === "boolean" ||
			(typeof value === "number" && Number.isFinite(value))
		)
			return value;
		check(typeof value === "object" && value !== null);
		const array = Array.isArray(value);
		if (!array) {
			const prototype = Object.getPrototypeOf(value);
			check(prototype === null || prototype === Object.prototype);
		}
		const keys = Reflect.ownKeys(value);
		if (array) check(keys.length === value.length + 1 && value.length <= budget);
		const result: Record<string, unknown> | unknown[] = array ? [] : Object.create(null);
		let index = 0;
		for (const key of keys) {
			if (array && key === "length") continue;
			check(typeof key === "string" && (!array || key === String(index++)));
			budget -= key.length;
			check(budget >= 0);
			const desc = Object.getOwnPropertyDescriptor(value, key);
			check(desc?.enumerable && Object.hasOwn(desc, "value"));
			Object.defineProperty(result, key, { value: copy(desc.value, depth + 1), enumerable: true });
		}
		return Object.freeze(result);
	}
	return copy(input, 0);
}
function check(condition: unknown): asserts condition {
	if (!condition) throw new TypeError("Invalid decision event");
}
function keys(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
	check(
		value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			Object.keys(value).every((key) => allowed.includes(key)),
	);
}
function str(value: unknown, max = 8192): boolean {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}
function ref(value: unknown) {
	keys(value, ["type", "id"]);
	check(str(value.type) && str(value.id));
}
export function snapshotDecisionEvent(input: unknown): DecisionEvent {
	const e = captureEvent(input);
	const json = JSON.stringify(e);
	check(json.length <= 8192 && new TextEncoder().encode(json).length <= 8192);

	keys(e, [
		"schema",
		"version",
		"redactionVersion",
		"decisionId",
		"tenantId",
		"evaluatedAt",
		"surface",
		"guarantee",
		"actor",
		"credentialId",
		"subject",
		"delegationChain",
		"operation",
		"field",
		"resource",
		"policyVersion",
		"policyDigest",
		"outcome",
		"code",
		"matched",
		"allowlistedAttributes",
	]);
	check(
		e.schema === "rolebook/decision-event/v1" &&
			e.version === 1 &&
			e.redactionVersion === 1 &&
			typeof e.decisionId === "string" &&
			/^[0-9a-f]{32}$/.test(e.decisionId) &&
			str(e.tenantId, 128) &&
			Number.isSafeInteger(e.evaluatedAt) &&
			Number(e.evaluatedAt) >= 0,
	);
	check(
		typeof e.operation === "string" &&
			e.operation.length <= 257 &&
			(e.guarantee === "strict" || e.guarantee === "best-effort") &&
			validDecisionCode(
				e.surface as DecisionSurface,
				e.outcome as DecisionOutcome,
				e.code as string,
			),
	);
	ref(e.actor);
	const delegated =
		e.surface === "sharing.checkDelegated" ||
		e.surface === "sharing.protectedWrite" ||
		e.surface === "sharing.execute";
	if (e.delegationChain !== undefined) check(delegated);
	if (e.surface === "decision-service")
		check(
			(e.actor as ResourceRef).type === "service_actor" &&
				str(e.credentialId, 128) &&
				e.subject !== undefined &&
				e.resource !== undefined,
		);
	if (
		e.surface === "core" ||
		(e.surface as string).startsWith("middleware.") ||
		e.surface === "decision-service"
	)
		check(e.guarantee === "best-effort");
	if (e.surface === "sharing.execute" || e.surface === "sharing.protectedWrite")
		check(e.guarantee === "strict");
	if (e.outcome === "allowed") check(e.resource !== undefined);
	if (e.subject !== undefined) ref(e.subject);
	if (e.resource !== undefined) ref(e.resource);
	for (const key of ["credentialId", "field", "policyVersion", "policyDigest"])
		if (e[key] !== undefined) check(str(e[key]));
	if (e.matched !== undefined) {
		keys(e.matched, ["effect", "role", "ruleId", "via"]);
		check((e.matched.effect === "allow" || e.matched.effect === "deny") && str(e.matched.role));
		if (e.matched.ruleId !== undefined) check(str(e.matched.ruleId));
		if (e.matched.via !== undefined) ref(e.matched.via);
	}
	if (e.delegationChain !== undefined) {
		check(Array.isArray(e.delegationChain));
		for (const g of e.delegationChain) {
			keys(g, ["grantId", "incarnation", "revision"]);
			check(
				str(g.grantId) &&
					str(g.incarnation) &&
					Number.isSafeInteger(g.revision) &&
					Number(g.revision) > 0,
			);
		}
	}
	if (e.allowlistedAttributes !== undefined) {
		const attrs = e.allowlistedAttributes;
		check(attrs && typeof attrs === "object" && !Array.isArray(attrs));
		for (const [k, v] of Object.entries(attrs))
			check(str(k, 128) && (v === null || ["string", "number", "boolean"].includes(typeof v)));
	}
	return e as unknown as DecisionEvent;
}
export function createDecisionEvent(
	input: Omit<DecisionEvent, "schema" | "version" | "redactionVersion" | "decisionId">,
): DecisionEvent {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return snapshotDecisionEvent({
		...input,
		schema: "rolebook/decision-event/v1",
		version: 1,
		redactionVersion: 1,
		decisionId: Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""),
	});
}
