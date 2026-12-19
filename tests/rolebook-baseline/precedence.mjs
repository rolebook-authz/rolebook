import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	AuthorizationError,
	createAuthorizer,
	definePolicy,
	trustedResource,
	projectAllowedFields,
} from "../../dist/index.js";
const f = JSON.parse(readFileSync(new URL("./precedence.json", import.meta.url), "utf8"));
const subject = { type: "person", id: "s" },
	group = { type: "team", id: "g" };
const space = { type: "space", id: "w" },
	doc = { type: "doc", id: "d" };
const permission = "doc:read";
const grant = { subject, role: "reader", scope: { resource: doc, appliesTo: "self" } };
const restriction = {
	subject: group,
	role: "guard",
	scope: { resource: space, appliesTo: "descendants" },
};
const engine = createAuthorizer(definePolicy(f.policy));
const results = { decisions: 0, projections: 0, getterCalls: 0, traceLimit: 0 };

// Report only the origin, even if a malformed match includes extra properties.
function origin(entry) {
	const role = entry?.role === "guard" || entry?.role === "reader" ? entry.role : "unknown";
	const via = entry?.via;
	if (via === undefined) return `${role}/direct`;
	return via?.type === group.type && via.id === group.id ? `${role}/team:g` : `${role}/other`;
}

function checkOrigin(locator, actual, expected) {
	try {
		assert.deepEqual(actual, expected);
	} catch {
		console.error(`${locator} expected ${origin(expected)} observed ${origin(actual)}`);
		process.exit(1);
	}
}

for (const assignments of [
	[grant, restriction],
	[restriction, grant],
]) {
	const auth = engine.bind({ subject, principals: [group], assignments });
	for (const test of f.cases) {
		const request = {
			permission,
			resource: trustedResource(doc, [space], test.attributes),
			...(test.field ? { field: test.field } : {}),
		};
		const denied = test.decision === "EXPLICIT_DENY";
		const expected = {
			allowed: !denied,
			code: test.decision,
			permission,
			reason: f.reasons[test.decision],
			matched: denied
				? { effect: "deny", role: "guard", permission, via: group }
				: { effect: "allow", role: "reader", permission },
		};
		const explain = auth.explain(request, { detail: "conditions" });
		let enforced;
		if (denied) {
			assert.throws(
				() => auth.enforce(request),
				(error) => {
					assert.ok(error instanceof AuthorizationError);
					enforced = error.decision;
					return true;
				},
			);
		} else enforced = auth.enforce(request);
		const locator = `${test.name}/${assignments[0].role}-first`;
		for (const [method, actual] of Object.entries({
			check: auth.check(request),
			enforce: enforced,
			explain,
		})) {
			checkOrigin(`${locator}/${method}`, actual.matched, expected.matched);
			for (const key of Object.keys(expected))
				if (key !== "matched") assert.deepEqual(actual[key], expected[key], `${test.name} ${key}`);
		}
		for (const [index, item] of test.trace.entries()) {
			const [role] = item.split(":");
			const entry = explain.trace[index];
			checkOrigin(
				`${locator}/trace/${index}`,
				{ role: entry?.role, via: entry?.via },
				{ role, via: role === "guard" ? group : undefined },
			);
		}
		assert.deepEqual(
			explain.trace.map((t) => `${t.role}:${t.details.reasonCode}`),
			test.trace,
			test.name,
		);
		assert.equal(explain.traceTruncated, false);
		assert.equal(explain.conditionTraceTruncated, false);
		assert.doesNotMatch(JSON.stringify(explain), /restricted-marker|open-marker/);
		results.decisions++;
	}
	const projected = projectAllowedFields(auth, {
		permission,
		resource: trustedResource(doc, [space], { status: "restricted-marker" }),
		fields: f.projection.fields,
		record: {
			title: "memo",
			billing: {
				total: 42,
				get secret() {
					results.getterCalls++;
					throw Error("getter invoked");
				},
			},
		},
	});
	assert.equal(projected.valid, true);
	assert.deepEqual(JSON.parse(JSON.stringify(projected.projected)), f.projection.projected);
	results.projections++;
}
assert.equal(results.getterCalls, 0);
const rules = Array.from({ length: 64 }, (_, i) => ({
	effect: "deny",
	permission,
	fields: [`other${i}`],
}));
rules.push({ effect: "allow", permission });
const wide = createAuthorizer(
	definePolicy({ resources: f.policy.resources, roles: { reader: { scope: "doc", rules } } }),
);
const capped = wide.explain({
	subject,
	assignments: [grant],
	permission,
	resource: trustedResource(doc, [space]),
	field: "title",
});
assert.equal(capped.code, "ALLOWED");
assert.equal(capped.trace.length, 64);
assert.equal(capped.traceTruncated, true);
results.traceLimit = capped.trace.length;
console.log(JSON.stringify(results, null, 2));
