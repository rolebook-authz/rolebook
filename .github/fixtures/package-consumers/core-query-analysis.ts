import * as core from "@rolebook/core";
import { analyzeListRelevance, type ListRelevance } from "@rolebook/core/query-analysis";

const policy = core.definePolicy({
	resources: { doc: { actions: ["read"] } },
	roles: { reader: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] } },
});
const subject = { type: "user", id: "u" };
const ref = { type: "doc", id: "d" };
const binding = {
	subject,
	assignments: [{ subject, role: "reader", scope: { resource: ref, appliesTo: "self" } }],
} as const satisfies core.BindInput;
const bound = core.createAuthorizer(policy).bind(binding);
bound.allowedScopes({ permission: "doc:read", scopeType: "doc" });
bound.check({ permission: "doc:read", resource: core.trustedResource(ref) });
const result: ListRelevance = analyzeListRelevance(policy, binding, "doc:read");
if (result.valid) {
	const conditions: readonly core.PolicyCondition[] = result.conditions;
	const scopes: readonly core.ResourceRef[] = result.scopes;
	void [conditions, scopes];
	// @ts-expect-error The scope collection is immutable.
	result.scopes.push(ref);
	// @ts-expect-error Conditions are readonly.
	result.conditions = [];
} else {
	const code: core.ScopeFilterInvalidCode = result.code;
	void code;
}
// @ts-expect-error Query analysis is available only through the dedicated subpath.
void core.analyzeListRelevance;
// @ts-expect-error The result type stays off the root too.
export type RootResult = core.ListRelevance;
