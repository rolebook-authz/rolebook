import {
	DefaultRoleManager,
	getLogger,
	newCachedEnforcer,
	newEnforcer,
	newModelFromString,
	StringAdapter,
} from "casbin";
import { settle, settleAsync } from "./records.mjs";

/** The stock role manager and effector, with logging off. No rows means no adapter. */
export async function createEnforcer(model, rows, kind = "stock") {
	const create = { stock: newEnforcer, cached: newCachedEnforcer }[kind];
	const parsed = newModelFromString(model);
	const enforcer = await (rows === null
		? create(parsed, false)
		: create(parsed, new StringAdapter(rows), false));
	if (getLogger().isEnable()) throw new Error("Casbin logging is on");
	return enforcer;
}

const readBoolean = (value) =>
	typeof value === "boolean" ? String(value) : `NON_BOOLEAN:${typeof value}`;
const readExplained = (value) =>
	Array.isArray(value) ? readBoolean(value[0]) : `NON_ARRAY:${typeof value}`;

/** The four standard ways to ask for one decision with the model's matcher. `args` are the values of the request definition. */
export const SINGLE = {
	enforceSync: (enforcer, args) => settle(() => enforcer.enforceSync(...args), readBoolean),
	enforce: (enforcer, args) => settleAsync(() => enforcer.enforce(...args), readBoolean),
	enforceExSync: (enforcer, args) => settle(() => enforcer.enforceExSync(...args), readExplained),
	enforceEx: (enforcer, args) => settleAsync(() => enforcer.enforceEx(...args), readExplained),
};
export const isSync = (arm) => arm.endsWith("Sync");

/** Every way to ask for an ordered list. The results keep the order of the requests. */
export const ORDERED = {
	batchEnforce: async (enforcer, list) => {
		const read = (values) => (Array.isArray(values) ? values.map(readBoolean) : ["NON_ARRAY"]);
		const outcome = await settleAsync(() => enforcer.batchEnforce(list), read);
		// One rejection rejects the whole batch, so it is the outcome of every request in it.
		return Array.isArray(outcome) ? outcome : list.map(() => outcome);
	},
	"enforceSync-loop": (enforcer, list) => list.map((args) => SINGLE.enforceSync(enforcer, args)),
};

/** One configuration call of a ledger entry. */
export async function configure(enforcer, { call, args, returns }) {
	const values = args.map((value) =>
		value?.DefaultRoleManager === undefined
			? value
			: new DefaultRoleManager(value.DefaultRoleManager),
	);
	const result = await enforcer[call](...values);
	if (returns !== undefined && result !== returns)
		throw new Error(`${call} returned ${result}, expected ${returns}`);
}
