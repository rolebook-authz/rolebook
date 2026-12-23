import * as core from "@rolebook/core";
import * as authoring from "@rolebook/core/authoring";
import * as queryAnalysis from "@rolebook/core/query-analysis";

const { check, definePolicy, trustedResource } = core;
const { compilePolicy, defineFactSchema, validateFacts } = authoring;
const { analyzeListRelevance } = queryAnalysis;

const policy = definePolicy({
	version: "runtime",
	resources: { document: { actions: ["read"] } },
	roles: {
		reader: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		blocker: {
			scope: "document",
			rules: [{ effect: "deny", permission: "document:read" }],
		},
	},
});
const subject = { type: "user", id: "user-1" };
const ref = { type: "document", id: "document-1" };
const resource = trustedResource(ref);
const allowed = check(policy, {
	subject,
	assignments: [{ subject, role: "reader", scope: { resource: ref, appliesTo: "self" } }],
	permission: "document:read",
	resource,
});
const denied = check(policy, {
	subject,
	assignments: [{ subject, role: "blocker", scope: { resource: ref, appliesTo: "self" } }],
	permission: "document:read",
	resource,
});
const malformed = check(policy, {
	subject,
	assignments: [],
	permission: "document:missing",
	resource,
});
if (!allowed.allowed || allowed.code !== "ALLOWED") throw new Error(JSON.stringify(allowed));
if (denied.allowed || denied.code !== "EXPLICIT_DENY") throw new Error(JSON.stringify(denied));
if (malformed.allowed || malformed.code !== "INVALID_REQUEST") {
	throw new Error(JSON.stringify(malformed));
}

// The optional authoring entry point, from the same packed tarball: a schema, a policy with an
// undeclared fact that the check rejects, one it accepts, and a request missing a required fact.
const schema = defineFactSchema({
	format: "rolebook-fact-schema",
	version: 1,
	id: "runtime",
	facts: { "resource.ownerId": { types: ["string"], required: true } },
});
const conditional = (fact) => ({
	version: "runtime",
	resources: { document: { actions: ["read"] } },
	roles: {
		owner: {
			scope: "document",
			rules: [
				{
					effect: "allow",
					permission: "document:read",
					where: { fact, operator: "equals", value: { fact: "subject.id" } },
				},
			],
		},
	},
});
const codes = (result) => result.diagnostics.map((entry) => `${entry.code} ${entry.pointer}`);
const mistyped = compilePolicy(conditional("resource.ownerIdd"), schema);
const accepted = compilePolicy(conditional("resource.ownerId"), schema);
const facts = validateFacts(schema, { subject, resource });
if (mistyped.ok || codes(mistyped).join() !== "UNKNOWN_FACT /roles/owner/rules/0/where/fact") {
	throw new Error(JSON.stringify(mistyped));
}
if (!accepted.ok || accepted.diagnostics.length !== 0) throw new Error(JSON.stringify(accepted));
if (facts.ok || codes(facts).join() !== "MISSING_REQUIRED_FACT /resource/ownerId") {
	throw new Error(JSON.stringify(facts));
}
const binding = {
	subject,
	assignments: [{ subject, role: "owner", scope: { resource: ref, appliesTo: "self" } }],
};
const relevance = analyzeListRelevance(
	definePolicy(conditional("resource.ownerId")),
	binding,
	"document:read",
);
if (
	!relevance.valid ||
	relevance.scopes[0]?.id !== ref.id ||
	relevance.conditions[0]?.value.fact !== "subject.id" ||
	!Object.isFrozen(relevance.conditions[0].value)
)
	throw new Error(JSON.stringify(relevance));
const invalid = analyzeListRelevance(policy, binding, "document:read");
if (invalid.valid || invalid.code !== "UNKNOWN_ROLE") throw new Error(JSON.stringify(invalid));

// The compiler for reusable conditions and permission sets is internal: no entry point exports it,
// its file cannot be imported from the package, and a module is not a policy.
const moduleExports = [core, authoring, queryAnalysis]
	.flatMap(Object.keys)
	.filter((name) => /module|origin|expand/i.test(name));
if (moduleExports.length > 0) throw new Error(`unexpected exports: ${moduleExports.join()}`);
const internalImport = await import("@rolebook/core/internal/authoring-module.js").then(
	() => "loaded",
	(error) => error.code,
);
if (internalImport !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw new Error(String(internalImport));
const moduleInput = {
	format: "rolebook-module",
	version: 1,
	conditions: {},
	permissionSets: {},
	policy: conditional("resource.ownerId"),
};
const asPolicy = compilePolicy(moduleInput, schema);
if (asPolicy.ok || codes(asPolicy).join() !== "INVALID_POLICY ") {
	throw new Error(JSON.stringify(asPolicy));
}
console.log(JSON.stringify({ ok: true, rolebook: import.meta.resolve("@rolebook/core") }));
