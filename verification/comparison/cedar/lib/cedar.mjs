// Everything Cedar needs beyond the application record is built here, inside the timed request,
// so a timed request includes entity construction and both bridge crossings.
import * as cedar from "@cedar-policy/cedar-wasm/nodejs";
import { fixtureText } from "./pins.mjs";
import { attributesOf } from "./records.mjs";

export { cedar };

const SCHEMA = "approvals";
const ACTION = { type: "Action", id: "approve" };

export function cedarPrincipal({ actor, limit, approverOf }) {
	return {
		uid: { type: "User", id: actor },
		attrs: { approvalLimit: limit },
		parents: approverOf.map((workspace) => ({ type: "Group", id: `approvers-${workspace}` })),
	};
}

export function cedarResource(invoice) {
	return {
		uid: { type: "Invoice", id: invoice.id },
		attrs: attributesOf(invoice),
		parents: [{ type: "Workspace", id: invoice.workspace }],
	};
}

function prepareCedar(policy) {
	const parsed = cedar.preparsePolicySet(policy, {
		staticPolicies: fixtureText(`${policy}.cedar`),
	});
	if (parsed.type !== "success")
		throw new Error(`Cedar rejected ${policy}: ${JSON.stringify(parsed)}`);
}

function prepareCedarSchema() {
	const parsed = cedar.preparseSchema(SCHEMA, fixtureText("schema.cedarschema"));
	if (parsed.type !== "success")
		throw new Error(`Cedar rejected the schema: ${JSON.stringify(parsed)}`);
}

/** `mark` names each finished setup phase, so cold.mjs can time the setup of the engine it uses. */
export const cedarEngine = (validated) => (policy, mark) => {
	prepareCedar(policy);
	mark?.("compile");
	if (validated) {
		prepareCedarSchema();
		mark?.("schema");
	}
	const call = (principal, resource) => {
		const request = {
			principal: principal.uid,
			action: ACTION,
			resource: resource.uid,
			context: {},
			preparsedPolicySetId: policy,
			entities: [principal, resource],
		};
		if (validated) {
			request.preparsedSchemaName = SCHEMA;
			request.validateRequest = true;
		}
		return cedar.statefulIsAuthorized(request);
	};
	return {
		fresh: ({ authority, invoice }) => call(cedarPrincipal(authority), cedarResource(invoice)),
		// 4.15.0 has no preparsed entities: the principal object is reused, but crosses the bridge
		// and is parsed again on every call.
		bind(authority) {
			const principal = cedarPrincipal(authority);
			return (invoice) => call(principal, cedarResource(invoice));
		},
		outcome: cedarOutcome,
	};
};

/**
 * Cedar reports `deny` for both a forbid and the default. For this fixture only, a non-empty
 * determining set on a deny means a forbid decided it. Any evaluation error is its own outcome.
 */
export function cedarOutcome(answer) {
	if (answer.type !== "success") return "FAILURE";
	const { decision, diagnostics } = answer.response;
	if (diagnostics.errors.length > 0) return "EVALUATION_ERROR";
	if (decision === "allow") return "ALLOWED";
	return diagnostics.reason.length > 0 ? "EXPLICIT_DENY" : "NOT_GRANTED";
}
