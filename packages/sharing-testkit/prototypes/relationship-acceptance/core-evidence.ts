/**
 * ROLEBOOK-71 acceptance: the only place a Core-level case meets the real Core (the built
 * `@rolebook/core` package). Nothing here decides anything: a policy is compiled by `definePolicy`, and
 * a check is answered by `createAuthorizer(policy).check`. Test-only: outside every `src/`.
 */
import {
	type AuthorizationDecision,
	createAuthorizer,
	definePolicy,
	PolicyError,
	type RolebookPolicy,
} from "@rolebook/core";
import type { DecidedExpectation, ExpandedAssignment, FixturePolicy, Ref } from "./fixture.js";
import { refText } from "./fixture.js";

export type CoreCompile =
	| { readonly ok: true; readonly policy: RolebookPolicy }
	| { readonly ok: false; readonly code: string; readonly message: string };

/** What the real Core makes of a raw policy: the compiled policy, or its `PolicyError`. */
export function compileOnCore(policy: unknown): CoreCompile {
	try {
		return { ok: true, policy: definePolicy(policy as never) as unknown as RolebookPolicy };
	} catch (error) {
		if (error instanceof PolicyError)
			return { ok: false, code: error.code, message: error.message };
		throw error;
	}
}

export interface CoreProbe {
	readonly subject: Ref;
	readonly principals?: readonly Ref[];
	readonly assignments: readonly ExpandedAssignment[];
	readonly resource: Ref;
	readonly ancestors: readonly Ref[];
	readonly permission: string;
	readonly field?: string;
}

/** Core's flat input for a probe: `principals` is present only when there are some, as today. */
export function coreInput(probe: CoreProbe) {
	const principals = probe.principals ?? [];
	return {
		bind: {
			subject: probe.subject,
			...(principals.length === 0 ? {} : { principals }),
			assignments: probe.assignments,
		},
		resource: { ref: probe.resource, ancestors: probe.ancestors, attributes: {} },
	};
}

export function checkOnCore(policy: RolebookPolicy, probe: CoreProbe): AuthorizationDecision {
	const { bind, resource } = coreInput(probe);
	return createAuthorizer(policy).check({
		...bind,
		permission: probe.permission,
		resource,
		...(probe.field === undefined ? {} : { field: probe.field }),
	});
}

/**
 * Core's decision in the form a case states it. The matched role is compared only when the case
 * names one; a contributing group is always reported, so a case that names none asserts there was
 * none.
 */
export function observedDecision(
	decision: AuthorizationDecision,
	expected: DecidedExpectation,
): DecidedExpectation {
	const matched = decision.matched;
	return {
		code: decision.code as DecidedExpectation["code"],
		...(expected.role === undefined || matched === undefined ? {} : { role: matched.role }),
		...(matched?.via === undefined ? {} : { via: refText(matched.via) }),
	};
}

/** The real Core's verdict on a chain, in the same form as the independent `checkChain`. */
export type CoreChainVerdict =
	| { readonly ok: true }
	| { readonly ok: false; readonly code: string; readonly reason: string };

/**
 * How the real Core judges a chain alone: with no assignment at all, a chain Core accepts answers
 * `NOT_GRANTED`, and a chain it refuses answers with the refusal's code and reason.
 */
export function chainOnCore(
	policy: RolebookPolicy,
	raw: FixturePolicy,
	resource: Ref,
	ancestors: readonly Ref[],
): CoreChainVerdict {
	const action = raw.resources[resource.type]?.actions[0] ?? "read";
	const decision = checkOnCore(policy, {
		subject: { type: "user", id: "chain-probe" },
		assignments: [],
		resource,
		ancestors,
		permission: `${resource.type}:${action}`,
	});
	return decision.code === "NOT_GRANTED"
		? { ok: true }
		: { ok: false, code: decision.code, reason: decision.reason };
}
