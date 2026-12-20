// The JSON file supplies independent expectations. This runner does not implement strict mode.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compilePolicy, defineFactSchema, validateFacts } from "../../dist/authoring.js";
import { createAuthorizer, trustedResource } from "../../dist/index.js";
const fixtures = JSON.parse(readFileSync(new URL("./strict-cases.json", import.meta.url), "utf8"));
const subject = { type: "person", id: "s" };
const ref = { type: "doc", id: "d" };
const permission = "doc:read";
const grant = { permission, effect: "allow" };
const assignments = [{ subject, role: "reader", scope: { resource: ref, appliesTo: "self" } }];
const where = (operator) => ({ fact: "resource.status", operator, value: "blocked" });
const rules = {
	allowUnlessBlocked: [{ ...grant, where: where("notEquals") }],
	grantWithRestriction: [grant, { permission, effect: "deny", where: where("equals") }],
	unconditional: [grant],
};
assert.deepEqual(Object.keys(rules), fixtures.policies);
// A future test-only adapter can pass its internal compile function directly.
export function checkCases(compileStrictPolicy) {
	const count = { baseline: 0, expectedCore: 0, expectedRefusal: 0, strictExecuted: 0 };
	for (const { name, declaration, validation, strict } of fixtures.profiles) {
		const schema = defineFactSchema({
			format: "rolebook-fact-schema",
			version: 1,
			id: "docs",
			facts: {},
			resources: { doc: { actions: { read: { "resource.status": declaration } } } },
		});
		for (const [index, kind] of fixtures.policies.entries()) {
			const policy = {
				resources: { doc: { actions: ["read"] } },
				roles: { reader: { scope: "doc", rules: rules[kind] } },
			};
			const legacy = compilePolicy(policy, schema);
			assert.equal(legacy.ok, true, name);
			const engine = createAuthorizer(legacy.policy);
			const candidate = compileStrictPolicy?.(policy, schema);
			if (compileStrictPolicy) assert.equal(candidate.ok, true, name);
			for (const [input, { attributes, core }] of Object.entries(fixtures.inputs)) {
				const label = [name, kind, input].join("/");
				const resource = trustedResource(ref, [], attributes);
				const request = { subject, assignments, permission, resource };
				const diagnostics = validateFacts(schema, { subject, resource, action: "read" });
				const d = validation[input];
				assert.equal(diagnostics.ok, d === "ok", label);
				assert.deepEqual(
					diagnostics.diagnostics.map((v) => v.code),
					d === "ok" ? [] : [d],
					label,
				);
				const decision = engine.check(request);
				assert.equal(decision.code, core[index], label);
				assert.equal(decision.allowed, core[index] === "ALLOWED", label);
				count.baseline++;
				const expected = strict[input];
				assert.ok(expected === "core" || expected === "FACTS_INVALID", label);
				if (expected === "core") count.expectedCore++;
				else count.expectedRefusal++;
				if (compileStrictPolicy) {
					const actual = candidate.authorizer.check(request);
					assert.deepEqual(
						actual,
						expected === "core"
							? { kind: "decision", decision }
							: { kind: "refused", code: "FACTS_INVALID" },
						label,
					);
					count.strictExecuted++;
				}
			}
		}
	}
	assert.equal(count.baseline, 75);
	return count;
}
if (import.meta.main) console.log(JSON.stringify(checkCases(), null, 2));
