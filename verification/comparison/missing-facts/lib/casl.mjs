import { subject as typed } from "@casl/ability";

export async function caslVariant(policy, { subject, cases }) {
	const { defineAbilityFor } = await import(`../fixtures/${policy}.casl.mjs`);
	const ability = defineAbilityFor(subject);
	const answers = {};
	for (const [id, invoice] of Object.entries(cases)) {
		try {
			// A copy, because CASL marks the object it is given with its type.
			const resource = typed("Invoice", { ...invoice });
			const rule = ability.relevantRuleFor("approve", resource);
			answers[id] = {
				decision: ability.can("approve", resource) ? "allow" : "deny",
				reported: rule ? (rule.inverted ? "cannot" : "can") : "no rule",
				errors: [],
			};
		} catch (error) {
			answers[id] = { decision: null, reported: null, errors: [`THROWN:${error.name}`] };
		}
	}
	return answers;
}
