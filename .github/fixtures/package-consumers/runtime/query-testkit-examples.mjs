import { definePolicy, trustedResource } from "@rolebook/core";
import { compareAuthorizedList } from "@rolebook/query-testkit";

// A packaged broken example on Node, the way the guide tells a reader to use one: the TypeScript
// files are copied out of node_modules (Node strips types only outside it) into
// `./query-testkit-broken/`, beside this script, together with the `application.ts` they import.
// The control and the mutant run through the installed entry point against an oracle written here
// from the fixture described in the example's comment, not from the example's tables.
const dropTenant = await import("./query-testkit-broken/drop-tenant.ts");

const policy = definePolicy({
	version: "consumer-drop-tenant",
	resources: { queue: { actions: ["read"] }, ticket: { parent: "queue", actions: ["read"] } },
	roles: {
		owner_reader: {
			scope: "queue",
			rules: [
				{
					effect: "allow",
					permission: "ticket:read",
					where: { fact: "resource.ownerId", operator: "equals", value: { fact: "subject.id" } },
				},
			],
		},
	},
});
const subject = { type: "user", id: "u-1" };
const binding = {
	subject,
	assignments: [
		{
			subject,
			role: "owner_reader",
			scope: { resource: { type: "queue", id: "queue" }, appliesTo: "descendants" },
		},
	],
};

// Tenant acme only, ordered by subject then key: t-1 "alpha", t-2 "beta", t-3 "gamma".
const acme = new Map([
	["t-1", "u-1"],
	["t-2", "u-2"],
	["t-3", "u-1"],
]);
const oracle = {
	async authority() {
		return { policy, binding, permission: "ticket:read" };
	},
	async keys() {
		return ["t-1", "t-2", "t-3"];
	},
	async load(key) {
		if (!acme.has(key)) throw new Error(`no acme ticket ${key}`);
		return trustedResource({ type: "ticket", id: key }, [{ type: "queue", id: "queue" }], {
			ownerId: acme.get(key),
		});
	},
};

const { example } = dropTenant;
const run = (candidate) =>
	compareAuthorizedList({ oracle, candidate, size: example.size, maxPages: example.maxPages });

const control = await run(dropTenant.control());
if (!control.passed || control.findings.length !== 0) {
	throw new Error(`expected the drop-tenant control to pass, got ${JSON.stringify(control)}`);
}

const mutant = await run(dropTenant.broken());
const leaked = mutant.findings.some(
	(finding) =>
		finding.code === "UNEXPECTED_KEY" && finding.operation === "page" && finding.key === "t-9",
);
if (
	mutant.passed ||
	!leaked ||
	JSON.stringify(mutant.findings) !== JSON.stringify(example.expected)
) {
	throw new Error(`expected the drop-tenant findings, got ${JSON.stringify(mutant)}`);
}
console.log("query-testkit examples: drop-tenant control passed, mutant reported UNEXPECTED_KEY");
