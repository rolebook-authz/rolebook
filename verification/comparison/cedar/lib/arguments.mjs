import { checkName, RESULTS } from "./experiments.mjs";
import { isIgnored } from "./host.mjs";

/**
 * Parses the arguments of a measuring entry point before it reads or runs anything else. `mode` is
 * the flag that measures nothing, so it is refused together with any other. Unknown and repeated
 * arguments are refused, so none can be lost.
 */
export function readArguments(args, plan, mode) {
	const given = new Map();
	const left = [...args];
	while (left.length > 0) {
		const flag = left.shift();
		if (!["--session", "--replication", "--allow-busy", `--${mode}`].includes(flag))
			throw new Error(`Unknown argument ${flag}`);
		if (given.has(flag)) throw new Error(`${flag} is given twice`);
		const takesValue = flag === "--session" || flag === "--replication";
		given.set(flag, takesValue ? (left.shift() ?? "") : true);
	}
	if (given.has(`--${mode}`)) {
		if (given.size > 1) throw new Error(`--${mode} records nothing and takes no other argument`);
		return { [mode]: true, allowBusy: false };
	}
	const session = [...plan.sessions, plan.confirmation].find(
		(each) => each === given.get("--session"),
	);
	if (!session) throw new Error("Unknown --session");
	const replication = given.get("--replication");
	if (replication !== undefined) {
		checkName(replication);
		if (isIgnored(`${RESULTS}${replication}/s1-node.jsonl`))
			throw new Error(`Git ignores results/${replication}/, so its samples would not be committed`);
	}
	return { session, replication, allowBusy: given.has("--allow-busy"), [mode]: false };
}
