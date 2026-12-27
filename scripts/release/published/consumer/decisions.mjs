// Asserts both decisions of the README quick start as values, separately from its printed codes.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";

const subject = { type: "user", id: "alice" };
const workspace = { type: "workspace", id: "design" };
const authorization = createAuthorizer(
	definePolicy({
		resources: {
			workspace: { actions: ["read"] },
			project: { parent: "workspace", actions: ["read", "update"] },
		},
		roles: {
			viewer: {
				scope: "workspace",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	}),
).bind({
	subject,
	assignments: [
		{ subject, role: "viewer", scope: { resource: workspace, appliesTo: "descendants" } },
	],
});
const resource = trustedResource({ type: "project", id: "atlas" }, [workspace]);
const decide = (permission) => {
	const { allowed, code } = authorization.check({ permission, resource });
	return { allowed, code };
};

console.log(
	JSON.stringify({
		read: decide("project:read"),
		edit: decide("project:update"),
		module: realpathSync(fileURLToPath(import.meta.resolve("@rolebook/core"))),
	}),
);
