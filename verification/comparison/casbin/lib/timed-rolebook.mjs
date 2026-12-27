import { createAuthorizer, definePolicy } from "../../../../dist/index.js";
import { assignmentsOf, resourceOf, subjectOf } from "./records.mjs";
import { permissionOf, readDecision } from "./rolebook.mjs";

/**
 * Compiles the policy and returns one timed method. `input` turns application requests into what the
 * method takes, `call` is the timed part and `read` checks the raw answer after the clock has stopped.
 */
export function prepare({ policy, assignments }, method) {
	let faults = 0;
	const authorizer = createAuthorizer(definePolicy(policy), {
		onInternalError: () => {
			faults += 1;
		},
	});
	const bindingOf = (request) => ({
		subject: subjectOf(request),
		assignments: assignmentsOf(assignments, request.user),
	});
	const targetOf = (request) => ({
		permission: permissionOf(request),
		resource: resourceOf(request),
	});
	const wholeOf = ([request]) => ({ ...bindingOf(request), ...targetOf(request) });
	const bindings = new Map();
	/** One binding for each subject, reused by every later request of that subject. */
	const boundOf = (request) => {
		const key = JSON.stringify(subjectOf(request));
		if (!bindings.has(key)) bindings.set(key, authorizer.bind(bindingOf(request)));
		return bindings.get(key);
	};
	const methods = {
		check: { input: wholeOf, call: (request) => authorizer.check(request) },
		explain: { input: wholeOf, call: (request) => authorizer.explain(request) },
		bound: {
			input: ([request]) => ({ bound: boundOf(request), target: targetOf(request) }),
			call: ({ bound, target }) => bound.check(target),
		},
		// An ordered list pays for its one binding. The parity run checks that it has one subject.
		"bound-list": {
			input: (requests) => ({
				binding: bindingOf(requests[0]),
				targets: requests.map(targetOf),
			}),
			call: ({ binding, targets }) => {
				const bound = authorizer.bind(binding);
				return targets.map((target) => bound.check(target));
			},
		},
	};
	if (!Object.hasOwn(methods, method)) throw new Error(`unknown Rolebook method ${method}`);
	return {
		...methods[method],
		async: false,
		read(answer) {
			if (faults > 0) throw new Error("Rolebook reported an internal error");
			return (Array.isArray(answer) ? answer : [answer]).map(readDecision);
		},
		expected: (outcomes) => outcomes,
	};
}
