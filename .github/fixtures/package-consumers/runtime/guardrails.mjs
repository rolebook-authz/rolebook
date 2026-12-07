import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { createGuardedAuthorizer, createGuardrails } from "@rolebook/guardrails";

// The packed guardrails package on Node: wrap a packed Core authorizer, enforce a block rule,
// and confirm an allowed check passes when no guardrail applies.
const policy = definePolicy({
	version: "runtime-1",
	resources: {
		environment: { actions: ["deploy"] },
	},
	roles: {
		deployer: {
			scope: "environment",
			rules: [{ effect: "allow", permission: "environment:deploy" }],
		},
	},
});

const guardrails = createGuardrails({
	format: "rolebook.guardrails/1",
	policies: [
		{
			id: "block-prod-deploy",
			name: "Block production deploys",
			status: "enforced",
			when: [
				{ field: "permission", operator: "matches", values: ["environment:deploy"] },
				{ field: "scope.environment", operator: "isAnyOf", values: ["production"] },
			],
			effect: { type: "block" },
		},
	],
});

const subject = { type: "user", id: "alice" };
const prod = trustedResource({ type: "environment", id: "production" }, []);
const staging = trustedResource({ type: "environment", id: "staging" }, []);
const guarded = createGuardedAuthorizer(createAuthorizer(policy), () => guardrails);
const bound = guarded.bind({
	subject,
	principals: [],
	context: {},
	assignments: [
		{ subject, role: "deployer", scope: { resource: prod.ref, appliesTo: "self" } },
		{ subject, role: "deployer", scope: { resource: staging.ref, appliesTo: "self" } },
	],
});

const blocked = bound.check({ permission: "environment:deploy", resource: prod });
if (blocked.allowed || blocked.code !== "BLOCKED") {
	throw new Error(`expected BLOCKED, got ${JSON.stringify(blocked)}`);
}
const allowed = bound.check({ permission: "environment:deploy", resource: staging });
if (!allowed.allowed || allowed.code !== "ALLOWED") {
	throw new Error(`expected ALLOWED, got ${JSON.stringify(allowed)}`);
}
