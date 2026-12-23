// Everything Rolebook needs beyond the application record is built here, inside the timed request.
import { createAuthorizer, definePolicy, trustedResource } from "../../../../dist/index.js";
import { fixtureJson } from "./pins.mjs";
import { attributesOf } from "./records.mjs";

const PERMISSION = "invoice:approve";

export function rolebookBinding({ actor, limit, approverOf }) {
	return {
		subject: { type: "user", id: actor, attributes: { approvalLimit: limit } },
		assignments: approverOf.map((workspace) => ({
			subject: { type: "user", id: actor },
			role: "approver",
			scope: { resource: { type: "workspace", id: workspace }, appliesTo: "descendants" },
		})),
	};
}

export function rolebookResource(invoice, constructor) {
	const ref = { type: "invoice", id: invoice.id };
	const ancestors = [{ type: "workspace", id: invoice.workspace }];
	const attributes = attributesOf(invoice);
	return constructor ? trustedResource(ref, ancestors, attributes) : { ref, ancestors, attributes };
}

function rolebookAuthorizer(policy) {
	return createAuthorizer(definePolicy(fixtureJson(`${policy}.rolebook.json`)));
}

/** `mark` names each finished setup phase, so cold.mjs can time the setup of the engine it uses. */
export const rolebookEngine = (constructor) => (policy, mark) => {
	const authorizer = rolebookAuthorizer(policy);
	mark?.("compile");
	return {
		fresh: ({ authority, invoice }) =>
			authorizer.check({
				...rolebookBinding(authority),
				permission: PERMISSION,
				resource: rolebookResource(invoice, constructor),
			}),
		bind(authority) {
			const bound = authorizer.bind(rolebookBinding(authority));
			return (invoice) =>
				bound.check({
					permission: PERMISSION,
					resource: rolebookResource(invoice, constructor),
				});
		},
		// `matched` names the role and permission, not the rule, so the position is checked with
		// `explain` in parity.mjs and is not part of a timed request.
		outcome: (decision) => decision.code,
		explain: ({ authority, invoice }) =>
			authorizer.explain(
				{
					...rolebookBinding(authority),
					permission: PERMISSION,
					resource: rolebookResource(invoice, constructor),
				},
				{ detail: "conditions" },
			),
	};
};
