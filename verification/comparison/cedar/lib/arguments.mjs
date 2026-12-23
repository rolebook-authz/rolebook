import { experimentDirectory } from "./results.mjs";

/**
 * Parses the arguments of a measuring entry point before it reads or runs anything else. `mode` is
 * the flag that needs no session. Unknown arguments are refused, so a mistyped flag cannot be lost.
 */
export function readArguments(args, plan, mode) {
	const known = { session: undefined, replication: undefined, allowBusy: false, [mode]: false };
	const left = [...args];
	while (left.length > 0) {
		const flag = left.shift();
		if (flag === "--session") known.session = left.shift();
		else if (flag === "--replication") known.replication = left.shift() ?? "";
		else if (flag === "--allow-busy") known.allowBusy = true;
		else if (flag === `--${mode}`) known[mode] = true;
		else throw new Error(`Unknown argument ${flag}`);
	}
	const session = [...plan.sessions, plan.confirmation].find((each) => each === known.session);
	if (!session && !known[mode]) throw new Error("Unknown --session");
	return { ...known, session, directory: experimentDirectory(known.replication) };
}
