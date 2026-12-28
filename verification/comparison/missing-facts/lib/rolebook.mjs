import { rolebookRaw } from "../../casbin/lib/rolebook.mjs";
import { fixtureJson } from "./pins.mjs";

export function rolebookVariant(policy, { subject, cases }) {
	const definition = fixtureJson(`${policy}.rolebook.json`);
	const actor = { type: "user", id: subject.id };
	const workspace = { type: "workspace", id: "workspace-1" };
	const answers = {};
	for (const [id, attributes] of Object.entries(cases)) {
		const outcomes = rolebookRaw(definition, {
			subject: { ...actor, attributes: { approvalLimit: subject.approvalLimit } },
			// Rolebook assigns a role on a resource, so the invoice needs a parent. No rule reads it.
			assignments: [
				{
					subject: actor,
					role: "approver",
					scope: { resource: workspace, appliesTo: "descendants" },
				},
			],
			permission: "invoice:approve",
			resource: { ref: { type: "invoice", id: "invoice-1" }, ancestors: [workspace], attributes },
		});
		const codes = new Set(outcomes.map(([, code]) => code));
		if (codes.size !== 1)
			throw new Error(`Rolebook's resource forms disagree on ${id}: ${[...codes].join()}`);
		const [code] = codes;
		const decided = ["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"].includes(code);
		answers[id] = decided
			? { decision: code === "ALLOWED" ? "allow" : "deny", reported: code, errors: [] }
			: { decision: null, reported: null, errors: [code] };
	}
	return answers;
}
