import { createToolSession } from "@rolebook/ai";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";

// One user who may read customer c1, except its IBAN. Shared by the AI scenarios.
const policy = definePolicy({
	version: "runtime-1",
	resources: { customer: { actions: ["read"] } },
	roles: {
		support: {
			scope: "customer",
			rules: [
				{ effect: "allow", permission: "customer:read" },
				{ effect: "deny", permission: "customer:read", fields: ["iban"] },
			],
		},
	},
});
const subject = { type: "user", id: "alice" };
export const sessionInput = {
	tenantId: "acme",
	subject,
	assignments: [
		{
			subject,
			role: "support",
			scope: { resource: { type: "customer", id: "c1" }, appliesTo: "self" },
		},
	],
};
export const load = async ({ id }) => ({ id, name: "Ada", iban: "DE00" });
export const shown = { id: "c1", name: "Ada" };
export const readCustomer = {
	permission: "customer:read",
	resource: ({ id }) => trustedResource({ type: "customer", id }, []),
	output: { permission: "customer:read", fields: ["id", "name", "iban"] },
};
export const options = {
	authorizer: createAuthorizer(policy),
	session: () => createToolSession(sessionInput),
	bindings: { readCustomer },
};
