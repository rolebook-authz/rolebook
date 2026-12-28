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

function authorizerTemplate(policyImport: string, start = false): string {
	const binding = start
		? "BindInput<Role> & { readonly context: { readonly tenantId: string } }"
		: "BindInput<Role>";
	return `import { type BindInput, createAuthorizer } from "@rolebook/core";
import { policy } from "${policyImport}";

export const authorizer = createAuthorizer(policy);

export type Role = keyof typeof policy.roles & string;

/** The subject and roles of the signed-in user, or undefined when nobody is signed in. */
export async function getBinding(request: Request): Promise<${binding} | undefined> {
${BINDING_NOTE}${start ? "\n\t// Set context.tenantId to the verified tenant used for both assignments and resource queries." : ""}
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

/**
 * TanStack Start's marker for a server-only module: its import protection fails a production build in
 * which browser code reaches the file. At run time it is an empty module, in Vite or outside it.
 */
export const START_SERVER_ONLY = `import "@tanstack/react-start/server-only";\n`;

const START_MIDDLEWARE = `import { createMiddleware } from "@tanstack/react-start";
import { getBinding } from "./authorizer";

// Request middleware for server routes (server: { middleware: [requireBinding] }) and server functions
// (createServerFn().middleware([requireBinding])). Each one is a public endpoint: beforeLoad protects
// neither. The handler still checks the resource: authorizer.bind(context.binding).check(...).
// For a function called by a loader, return a refusal as data instead of throwing a Response.
// See https://rolebook.dev/docs/tanstack-start#guard-a-server-function
export const requireBinding = createMiddleware().server(async ({ next, request }) => {
	// Only the verified request names the caller. The incoming context can hold a sendContext value
	// that the browser chose, so it is never read here.
	let binding;
	try {
		binding = await getBinding(request);
	} catch {
		throw new Response("Session lookup failed", { status: 500, headers: { "cache-control": "no-store" } });
	}
	if (!binding?.context?.tenantId)
		throw new Response("Unauthorized", { status: 401, headers: { "cache-control": "no-store" } });
	// Always set the key, so that a value the caller sent under the same name is replaced.
	return next({ context: { binding } });
});
`;

/** Bundled frameworks resolve extensionless imports; Node ESM and tsc's nodenext need the .js suffix. */
export function importSuffix(framework: Framework): "" | ".js" {
	return framework === "next" || framework === "tanstack-start" ? "" : ".js";
}

export interface TemplateFile {
	readonly name: string;
	readonly contents: string;
}

/** The files init writes into the authz directory for a framework. */
export function templatesFor(framework: Framework): readonly TemplateFile[] {
	const policyImport = `./policy${importSuffix(framework)}`;
	if (framework === "tanstack-start")
		return [
			{ name: "policy.ts", contents: START_SERVER_ONLY + POLICY_TEMPLATE },
			{
				name: "authorizer.ts",
				contents: START_SERVER_ONLY + authorizerTemplate(policyImport, true),
			},
			// Browser code can reach this one: Start removes server() and its imports from that copy.
			{ name: "middleware.ts", contents: START_MIDDLEWARE },
		];
	const files: TemplateFile[] = [{ name: "policy.ts", contents: POLICY_TEMPLATE }];
	if (framework === "hono" || framework === "express" || framework === "fastify") {
		files.push({ name: "middleware.ts", contents: middlewareTemplate(framework, policyImport) });
	} else {
		files.push({ name: "authorizer.ts", contents: authorizerTemplate(policyImport) });
	}
	return files;
}
