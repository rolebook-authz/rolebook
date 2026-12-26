// The optional typed entry point from the packed tarball, on Node and on Bun: it compiles the reduced
// acceptance policy and answers every case of it through the one-shot and the bound handle.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAuthorizer } from "@rolebook/core";
import { compilePolicyV2 } from "@rolebook/core/typed";

const { policy, cases } = JSON.parse(
	readFileSync(new URL("reduced.json", import.meta.url), "utf8"),
);
const compiled = compilePolicyV2(policy);
assert.ok(compiled.ok, JSON.stringify(compiled));
const { handle } = compiled;
// `outputs` has no prototype, which JSON cannot say. Everything else is compared as it is, so a member
// that is present with the value `undefined` fails.
const comparable = (answer) =>
	answer.outputs && Object.getPrototypeOf(answer.outputs) === null
		? { ...answer, outputs: { ...answer.outputs } }
		: answer;

let answers = 0;
for (const { id, binding, resource, calls } of cases) {
	const bound = handle.bind(binding);
	for (const { operation, record, result, ...rest } of calls) {
		const request = operation === "allowedScopes" ? rest : { ...rest, resource };
		const input = record === undefined ? [] : [record];
		const once = handle[operation]({ ...binding, ...request }, ...input);
		assert.deepEqual(comparable(once), result, id);
		assert.deepEqual(comparable(bound[operation](request, ...input)), result, id);
		answers += 2;
	}
}
assert.ok(answers > 0);

// The two formats stay apart in the packed build too.
assert.throws(() => createAuthorizer(policy), { name: "PolicyError" });
const legacy = {
	resources: { doc: { actions: ["read"] } },
	roles: { reader: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] } },
};
createAuthorizer(legacy);
const refused = compilePolicyV2(legacy);
assert.deepEqual(
	refused.diagnostics.map(({ code }) => code),
	["INVALID_VERSION"],
);
assert.ok(!("handle" in refused));

console.log(
	JSON.stringify({
		ok: true,
		rolebook: import.meta.resolve("@rolebook/core/typed"),
		runtime: process.versions.bun === undefined ? "node" : "bun",
		answers,
	}),
);
