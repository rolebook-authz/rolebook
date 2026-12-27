import { isDeepStrictEqual } from "node:util";
import { createAuthorizer, definePolicy, trustedResource } from "../../../../dist/index.js";
import { assignmentsOf, resourceOf, settle, subjectOf } from "./records.mjs";

export { definePolicy };

export const permissionOf = ({ type, action }) => `${type}:${action}`;

/** The decision code. A decision whose boolean contradicts its code is reported, not repaired. */
export function readDecision(decision) {
	if (decision.allowed !== (decision.code === "ALLOWED"))
		return `INCONSISTENT:${decision.allowed}:${decision.code}`;
	return decision.code;
}

/**
 * Rolebook answers an internal fault with a coded denial and reports the fault apart from it. Here a
 * reported fault replaces the decision, so it cannot pass as an expected denial.
 */
function authorizerOf(policy) {
	let faults = 0;
	const authorizer = createAuthorizer(definePolicy(policy), {
		onInternalError: () => {
			faults += 1;
		},
	});
	const read = (decision) => {
		if (faults === 0) return readDecision(decision);
		faults = 0;
		return "INTERNAL_ERROR";
	};
	return { authorizer, read };
}

const RESOURCES = {
	"rolebook-ordinary": (resource) => resource,
	"rolebook-constructor": ({ ref, ancestors, attributes }) =>
		trustedResource(ref, ancestors, attributes),
};
export const VARIANTS = Object.keys(RESOURCES);

/** Each method takes the outcome of a real public call. `ordered` binds once for a whole list. */
export function rolebookArms(policy, assignments) {
	const { authorizer, read } = authorizerOf(policy);
	const bindingOf = (request) => ({
		subject: subjectOf(request),
		assignments: assignmentsOf(assignments, request.user),
	});
	return VARIANTS.map((variant) => {
		const target = (request) => ({
			permission: permissionOf(request),
			resource: RESOURCES[variant](resourceOf(request)),
		});
		const whole = (request) => ({ ...bindingOf(request), ...target(request) });
		return {
			variant,
			single: {
				"one-shot": (request) => settle(() => authorizer.check(whole(request)), read),
				bound: (request) =>
					settle(() => authorizer.bind(bindingOf(request)).check(target(request)), read),
				explain: (request) => settle(() => authorizer.explain(whole(request)), read),
			},
			ordered(requests) {
				const [{ user, subject }] = requests;
				for (const each of requests)
					if (each.user !== user || !isDeepStrictEqual(each.subject, subject))
						throw new Error("an ordered list must have one user and one subject");
				const bound = authorizer.bind(bindingOf(requests[0]));
				return requests.map((request) => settle(() => bound.check(target(request)), read));
			},
		};
	});
}

/** A request exactly as the ledger wrote it, one-shot and on both variants. */
export function rolebookRaw(policy, { resource, ...request }) {
	const { authorizer, read } = authorizerOf(policy);
	return VARIANTS.map((variant) => [
		variant,
		settle(() => authorizer.check({ ...request, resource: RESOURCES[variant](resource) }), read),
	]);
}
