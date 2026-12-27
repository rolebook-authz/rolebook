import { createEnforcer } from "./casbin.mjs";
import { casbinRequest } from "./records.mjs";

/** Loads the policy with one matcher and returns one timed method. See timed-rolebook.mjs. */
export async function prepare({ models, rows, format }, name) {
	const [matcher, method] = name.split("/");
	if (!Object.hasOwn(models, matcher)) throw new Error(`unknown Casbin matcher ${matcher}`);
	const enforcer = await createEnforcer(models[matcher], rows);
	const single = ([request]) => casbinRequest(format, request);
	const list = (requests) => requests.map((request) => casbinRequest(format, request));
	const methods = {
		enforceSync: { input: single, call: (args) => enforcer.enforceSync(...args) },
		enforce: { async: true, input: single, call: (args) => enforcer.enforce(...args) },
		"enforceSync-list": {
			input: list,
			call: (items) => items.map((args) => enforcer.enforceSync(...args)),
		},
		"enforce-list": {
			async: true,
			input: list,
			call: async (items) => {
				const answers = [];
				for (const args of items) answers.push(await enforcer.enforce(...args));
				return answers;
			},
		},
		batchEnforce: { async: true, input: list, call: (items) => enforcer.batchEnforce(items) },
	};
	if (!Object.hasOwn(methods, method)) throw new Error(`unknown Casbin method ${method}`);
	return {
		async: false,
		...methods[method],
		read: (answer) => (Array.isArray(answer) ? answer : [answer]),
		// Casbin answers with a boolean, so an explicit deny and a missing grant are both `false`.
		expected: (outcomes) => outcomes.map((outcome) => outcome === "ALLOWED"),
	};
}
