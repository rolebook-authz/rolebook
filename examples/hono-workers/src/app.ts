import { definePolicy, trustedResource, type RoleAssignment } from "@rolebook/core";
import { createRolebookMiddleware, type RolebookEnv } from "@rolebook/core/middleware/hono";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";

/**
 * Two project routes guarded by the Hono adapter, for the local Workers runtime.
 *
 * Everything the check trusts comes from the server: the credential selects the subject, its
 * workspace and its assignments, and the stored row supplies the resource's ancestry and status.
 * The route ID only selects a row inside that workspace.
 */

export interface Project {
	readonly workspaceId: string;
	readonly id: string;
	readonly title: string;
	readonly status: "active" | "archived";
}

/** Stands in for workspace-scoped storage. The fixtures are frozen: nothing here is ever written. */
const projects: readonly Project[] = Object.freeze([
	Object.freeze({
		workspaceId: "workspace-a",
		id: "active-a",
		title: "Active project A",
		status: "active",
	}),
	Object.freeze({
		workspaceId: "workspace-a",
		id: "archived-a",
		title: "Archived project A",
		status: "archived",
	}),
	Object.freeze({
		workspaceId: "workspace-b",
		id: "active-b",
		title: "Active project B",
		status: "active",
	}),
] satisfies Project[]);

const policy = definePolicy({
	version: "hono-workers-example",
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "update"] },
	},
	roles: {
		viewer: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		editor: {
			scope: "workspace",
			inherits: ["viewer"],
			rules: [
				{
					effect: "allow",
					permission: "project:update",
					where: { fact: "resource.status", operator: "equals", value: "active" },
				},
			],
		},
	},
});

type Role = keyof typeof policy.roles;

interface Session {
	readonly workspaceId: string;
	readonly subject: { readonly type: "user"; readonly id: string };
	readonly assignments: readonly RoleAssignment<Role>[];
}

function session(userId: string, role: Role, workspaceId: string): Session {
	const subject = { type: "user", id: userId } as const;
	return {
		workspaceId,
		subject,
		assignments: [
			{
				subject,
				role,
				scope: { resource: { type: "workspace", id: workspaceId }, appliesTo: "descendants" },
			},
		],
	};
}

/**
 * DEMO ONLY, NOT FOR PRODUCTION. These bearer values are public strings in a public repository, so
 * they authenticate nobody. Replace this map with verification of a real session or token, and load
 * the assignments from your own storage.
 */
const demoSessions: ReadonlyMap<string, Session> = new Map([
	["viewer-a", session("user-viewer-a", "viewer", "workspace-a")],
	["editor-a", session("user-editor-a", "editor", "workspace-a")],
	["editor-b", session("user-editor-b", "editor", "workspace-b")],
]);

function authenticate(authorization: string | undefined): Session | undefined {
	const token = /^Bearer (\S+)$/i.exec(authorization ?? "")?.[1];
	return token === undefined ? undefined : demoSessions.get(token);
}

/** One response for a missing project and for another workspace's project. */
function notFound(): HTTPException {
	return new HTTPException(404, { res: Response.json({ error: "Not Found" }, { status: 404 }) });
}

/** The new title when the body is exactly `{ "title": <non-empty string> }`. */
function parseTitle(body: string): string | undefined {
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const [field, ...others] = Object.entries(value);
	if (field === undefined || others.length > 0) return undefined;
	const [name, title] = field;
	return name === "title" && typeof title === "string" && title !== "" ? title : undefined;
}

/** What a caller may see. The workspace stays on the server. */
function represent(project: Project) {
	return { id: project.id, title: project.title, status: project.status };
}

export interface AppDependencies {
	/** The workspace-scoped query. It runs once per authenticated request, before the check. */
	readonly lookup?: (
		workspaceId: string,
		projectId: string,
	) => Project | undefined | Promise<Project | undefined>;
	/** Returns the renamed project. It runs only for an authorized request with a valid body. */
	readonly rename?: (project: Project, title: string) => Project | Promise<Project>;
	/** Where unexpected errors are reported. The response is the generic 500 either way. */
	readonly onInternalError?: (error: unknown) => void;
}

type AppEnv = {
	Variables: RolebookEnv<typeof policy>["Variables"] & {
		/** Set from the authenticated session only, never from the route, query, body or a header. */
		workspaceId: string;
		/** The row the check was decided on. */
		project: Project;
	};
};

export function createApp(dependencies: AppDependencies = {}) {
	const lookup =
		dependencies.lookup ??
		((workspaceId, projectId) =>
			projects.find((project) => project.workspaceId === workspaceId && project.id === projectId));
	const rename = dependencies.rename ?? ((project, title) => ({ ...project, title }));

	const app = new Hono<AppEnv>();
	const middleware = createRolebookMiddleware({
		policy,
		...(dependencies.onInternalError && { onInternalError: dependencies.onInternalError }),
		getBinding: (context: Context<AppEnv>) => {
			const current = authenticate(context.req.header("authorization"));
			if (current === undefined) return undefined;
			context.set("workspaceId", current.workspaceId);
			return { subject: current.subject, assignments: current.assignments };
		},
	});
	app.onError(middleware.onError);

	/** Loads the row once, keeps it on this request, and checks `permission` against it. */
	const requireProject = (permission: "project:read" | "project:update") =>
		middleware.requirePermission(async (context: Context<AppEnv>) => {
			const id = context.req.param("id");
			const project = id === undefined ? undefined : await lookup(context.get("workspaceId"), id);
			if (project === undefined) throw notFound();
			context.set("project", project);
			return {
				permission,
				resource: trustedResource(
					{ type: "project", id: project.id },
					[{ type: "workspace", id: project.workspaceId }],
					{ status: project.status },
				),
			};
		});

	app.get("/projects/:id", requireProject("project:read"), (context) =>
		context.json(represent(context.get("project"))),
	);

	app.patch("/projects/:id", requireProject("project:update"), async (context) => {
		// The body is read only here, after the check, so it can never influence the decision.
		const title = parseTitle(await context.req.text());
		if (title === undefined) return context.json({ error: "Bad Request" }, 400);
		// Nothing is stored: the response describes the renamed project and the next GET is unchanged.
		return context.json(represent(await rename(context.get("project"), title)));
	});

	return app;
}
