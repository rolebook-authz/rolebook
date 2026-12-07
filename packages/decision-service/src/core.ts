import type {
	AuthorizationDecision,
	Authorizer,
	AuthorizerOptions,
	CheckRequest,
	RolebookPolicy,
} from "@rolebook/core";
import type { DecisionCode } from "./types.js";

export type CoreOutcome =
	| { readonly kind: "decision"; readonly allowed: boolean; readonly code: DecisionCode }
	| { readonly kind: "no_decision"; readonly error: "authority_invalid" | "internal_fault" };

/** The shape of Core's `createAuthorizer`. The service always passes Core's own function. */
export type AuthorizerFactory = (
	policy: RolebookPolicy,
	options: AuthorizerOptions,
) => Pick<Authorizer, "bind">;

const COMPLETED: ReadonlySet<string> = new Set(["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"]);
const AUTHORITY_INVALID: ReadonlySet<string> = new Set([
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
]);

/**
 * Maps one Core decision. Only ALLOWED, EXPLICIT_DENY and NOT_GRANTED are completed decisions, and
 * only when `allowed` agrees with the code. Core's input-validation codes mean the trusted
 * authority produced input Core refused (the public request already passed preflight), so they
 * are `authority_invalid`. Anything else is `internal_fault`.
 */
export function mapCoreDecision(decision: AuthorizationDecision | undefined): CoreOutcome {
	const code = decision?.code;
	const allowed = decision?.allowed;
	if (typeof code === "string" && COMPLETED.has(code) && allowed === (code === "ALLOWED"))
		return { kind: "decision", allowed: code === "ALLOWED", code: code as DecisionCode };
	if (typeof code === "string" && AUTHORITY_INVALID.has(code) && allowed === false)
		return { kind: "no_decision", error: "authority_invalid" };
	return { kind: "no_decision", error: "internal_fault" };
}

/**
 * `createAuthorizer(policy,{onInternalError}).bind(binding).check(request)` with a fault hook
 * private to this one check. A synchronous notification, or any throw, is `internal_fault` and
 * overrides whatever Core returned.
 */
export function evaluateCore(
	factory: AuthorizerFactory,
	policy: RolebookPolicy,
	binding: unknown,
	request: CheckRequest,
): CoreOutcome {
	let faulted = false;
	let decision: AuthorizationDecision;
	try {
		const authorizer = factory(policy, {
			onInternalError: () => {
				faulted = true;
			},
		});
		decision = authorizer.bind(binding as never).check(request);
	} catch {
		return { kind: "no_decision", error: "internal_fault" };
	}
	if (faulted) return { kind: "no_decision", error: "internal_fault" };
	return mapCoreDecision(decision);
}
