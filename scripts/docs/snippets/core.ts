// Prelude for core snippets (prelude=core): the example policy from the quick start, an authorizer,
// a bound authorization for user_123, and a trusted project. Names are imported dynamically so a
// snippet can import the same functions itself.
const __rolebook = await import("@rolebook/core");

const policy = __rolebook.definePolicy({
	version: "4.0.0",
	resources: {
		organization: { actions: ["read"] },
		workspace: { parent: "organization", actions: ["read", "update"] },
		project: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		workspace_editor: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
	},
});

const authorizer = __rolebook.createAuthorizer(policy);

const authorization = authorizer.bind({
	subject: { type: "user", id: "user_123" },
	assignments: [
		{
			subject: { type: "user", id: "user_123" },
			role: "workspace_editor",
			scope: { resource: { type: "workspace", id: "ws_456" }, appliesTo: "descendants" },
		},
	],
});

const project = __rolebook.trustedResource(
	{ type: "project", id: "project_1" },
	[
		{ type: "workspace", id: "ws_456" },
		{ type: "organization", id: "org_1" },
	],
	{ ownerId: "user_123", status: "draft" },
);
