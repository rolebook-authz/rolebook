import type { Framework } from "./project.js";

/** The starting policy of the rolebook-setup skill: rename it to your own model. */
export function policyTemplate(individual = false): string {
	return `import { definePolicy } from "@rolebook/core";

// Rename the resources, actions and roles to your own model. Every action is concrete; a rule may
// use "type:*", a check never does. See https://rolebook.dev/docs/policies
export const policy = definePolicy({
	version: "1.0.0",
	resources: {
${individual ? "" : `		workspace: { actions: ["read"] },\n`}		project: {
${individual ? "" : `			parent: "workspace",\n`}			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
${
	individual
		? ""
		: `		workspace_member: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},\n`
}		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
`;
}
export const POLICY_TEMPLATE = policyTemplate();

const BINDING_NOTE = `	// Read the signed-in user from your own session, never from the request body, and load their
	// role assignments by tenant and user id. Until this is filled in, every check is denied.`;

function indent(text: string): string {
	return text
		.split("\n")
		.map((line) => `\t${line}`)
		.join("\n");
}

function authorizerTemplate(policyImport: string): string {
	return `import { type BindInput, createAuthorizer } from "@rolebook/core";
import { policy } from "${policyImport}";

export const authorizer = createAuthorizer(policy);

export type Role = keyof typeof policy.roles & string;

/** The subject and roles of the signed-in user, or undefined when nobody is signed in. */
export async function getBinding(request: Request): Promise<BindInput<Role> | undefined> {
${BINDING_NOTE}
	void request;
	return undefined;
}
`;
}

function middlewareTemplate(
	framework: "hono" | "express" | "fastify",
	policyImport: string,
): string {
	const parameter = { hono: "context", express: "request", fastify: "request" }[framework];
	const onError = {
		hono: "Register it with app.onError(rolebook.onError).",
		express: "Mount rolebook.onError after your routes.",
		fastify: "Install rolebook.onError with setErrorHandler in the plugin with your routes.",
	}[framework];
	return `import { createRolebookMiddleware } from "@rolebook/core/middleware/${framework}";
import { policy } from "${policyImport}";

// Protect a route with rolebook.requirePermission(...). ${onError}
// A missing record and a denied record should answer the same 404.
export const rolebook = createRolebookMiddleware({
	policy,
	getBinding: async (${parameter}) => {
${indent(BINDING_NOTE)}
		void ${parameter};
		return undefined;
	},
});
`;
}

export interface TemplateFile {
	readonly name: string;
	readonly contents: string;
}

/** The files init writes into the authz directory for a framework. */
export function templatesFor(framework: Framework): readonly TemplateFile[] {
	// Next.js resolves extensionless imports; Node ESM and tsc's nodenext need the .js suffix.
	const policyImport = framework === "next" ? "./policy" : "./policy.js";
	const files: TemplateFile[] = [{ name: "policy.ts", contents: POLICY_TEMPLATE }];
	if (framework === "hono" || framework === "express" || framework === "fastify") {
		files.push({ name: "middleware.ts", contents: middlewareTemplate(framework, policyImport) });
	} else {
		files.push({ name: "authorizer.ts", contents: authorizerTemplate(policyImport) });
	}
	return files;
}
