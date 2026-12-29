import { createEnforcer, SINGLE } from "../../casbin/lib/casbin.mjs";
import { fixtureText } from "./pins.mjs";

/** The matching row that decided, as Casbin explains it. The second value of a row names its rule. */
const decidingRow = ([, row]) => (row.length > 0 ? row[1] : "no row");

export async function casbinVariant(policy, { subject, cases }) {
	const enforcer = await createEnforcer(fixtureText(`${policy}.conf`), fixtureText("policy.csv"));
	const answers = {};
	for (const [id, invoice] of Object.entries(cases)) {
		const args = [subject, invoice, "approve"];
		const outcomes = new Set();
		for (const run of Object.values(SINGLE))
			outcomes.add((await run(enforcer, args)).replace("REJECTED:", "THROWN:"));
		if (outcomes.size !== 1)
			throw new Error(`Casbin's methods disagree on ${id}: ${[...outcomes].join()}`);
		const [outcome] = outcomes;
		if (outcome !== "true" && outcome !== "false")
			answers[id] = { decision: null, reported: null, errors: [outcome] };
		else
			answers[id] = {
				decision: outcome === "true" ? "allow" : "deny",
				reported: decidingRow(enforcer.enforceExSync(...args)),
				errors: [],
			};
	}
	return answers;
}
