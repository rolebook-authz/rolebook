import { cedar } from "../../cedar/lib/cedar.mjs";
import { fixtureText } from "./pins.mjs";

const schema = fixtureText("schema.cedarschema");
const policiesOf = (policy) => ({ staticPolicies: fixtureText(`${policy}.cedar`) });

export function cedarVariant(policy, { subject, cases }, validated) {
	const principal = { type: "User", id: subject.id };
	const answers = {};
	for (const [id, invoice] of Object.entries(cases)) {
		const resource = { type: "Invoice", id: "invoice-1" };
		const answer = cedar.isAuthorized({
			principal,
			action: { type: "Action", id: "approve" },
			resource,
			context: {},
			policies: policiesOf(policy),
			entities: [
				{
					uid: principal,
					attrs: { approvalLimit: subject.approvalLimit },
					parents: [{ type: "Group", id: "approvers" }],
				},
				{ uid: resource, attrs: invoice, parents: [] },
			],
			...(validated ? { schema, validateRequest: true } : {}),
		});
		if (answer.type !== "success") {
			// Cedar refuses the input and gives no decision.
			const errors = answer.errors.map(({ message }) => message);
			answers[id] = { decision: null, reported: null, errors };
			continue;
		}
		const { decision, diagnostics } = answer.response;
		answers[id] = {
			decision,
			reported: diagnostics.reason.join() || "no policy",
			errors: diagnostics.errors.map(({ policyId, error }) => `${policyId}: ${error.message}`),
		};
	}
	return answers;
}

/** What Cedar's own validator says about a policy before any request, which is where it reports a missing guard. */
export function cedarValidation(policy) {
	const answer = cedar.validate({ schema, policies: policiesOf(policy) });
	if (answer.type !== "success")
		throw new Error(`Cedar could not validate ${policy}: ${JSON.stringify(answer)}`);
	return answer.validationErrors.map(({ policyId, error }) => `${policyId}: ${error.message}`);
}
