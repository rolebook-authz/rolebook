import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ROOT } from "./pins.mjs";

const RESULTS = `${ROOT}results`;

/** Refuses unknown arguments, positional ones and an argument that is given twice. */
function parse(args, options) {
	const { values } = parseArgs({
		args,
		options: Object.fromEntries(
			Object.entries(options).map(([name, type]) => [name, { type, multiple: true }]),
		),
	});
	return Object.fromEntries(
		Object.entries(values).map(([name, given]) => {
			if (given.length > 1) throw new Error(`--${name} is given twice`);
			if (given[0] === "") throw new Error(`--${name} needs a value`);
			return [name, given[0]];
		}),
	);
}

function count(name, text, minimum) {
	const value = Number(text);
	if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < minimum)
		throw new Error(`--${name} must be a whole number of at least ${minimum}`);
	return value;
}

/** The arguments of measure.mjs and cold.mjs. Sizes come from the plan unless they are overridden. */
export function sessionArguments(args, plan) {
	const given = parse(args, {
		session: "string",
		pairs: "string",
		warmups: "string",
		out: "string",
		smoke: "boolean",
		"allow-busy-host": "boolean",
	});
	const names = [...plan.sessions, plan.confirmation];
	if (!names.includes(given.session)) throw new Error(`--session must be ${names.join(", ")}`);
	if (given.smoke && (given.pairs ?? given.warmups) !== undefined)
		throw new Error("--smoke sets the pairs and warmups itself");
	const planned = given.smoke ? plan.smoke : plannedSizes(plan, given.session);
	return {
		session: given.session,
		pairs: given.pairs === undefined ? planned.pairs : count("pairs", given.pairs, 1),
		warmups: given.warmups === undefined ? planned.warmups : count("warmups", given.warmups, 0),
		out: resolve(given.out ?? RESULTS),
		allowBusyHost: given["allow-busy-host"] ?? false,
	};
}

/** The sizes a session must have to be accepted. */
export const plannedSizes = (plan, session) => ({
	pairs: session === plan.confirmation ? plan.confirmationPairs : plan.sessionPairs,
	warmups: plan.warmupsPerVariant,
});

export function reportArguments(args) {
	const given = parse(args, { in: "string", json: "boolean" });
	return { directory: resolve(given.in ?? RESULTS), json: given.json ?? false };
}
