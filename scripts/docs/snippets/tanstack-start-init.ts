// Prelude for TanStack Start snippets that use the files `rolebook init` writes
// (prelude=tanstack-start-init): the authorizer, the middleware and the application's own query.
const { createAuthorizer: __createAuthorizer, definePolicy: __definePolicy } =
	await import("@rolebook/core");
const { createMiddleware: __createMiddleware } = await import("@tanstack/react-start");

const authorizer = __createAuthorizer(
	__definePolicy({
		resources: {
			workspace: { actions: ["read"] },
			project: { parent: "workspace", actions: ["read"] },
		},
		roles: {
			viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		},
	}),
);
type __Binding = import("@rolebook/core").BindInput<"viewer"> & {
	readonly context: { readonly tenantId: string };
};
declare const __binding: __Binding;
const requireBinding = __createMiddleware().server(({ next }) =>
	next({ context: { binding: __binding } }),
);

/** Looks up the project by tenant and ID together. */
declare function findProject(
	tenantId: string,
	id: string,
): Promise<{ readonly id: string; readonly workspaceId: string } | undefined>;

declare module "@tanstack/react-router" {
	interface FileRoutesByPath {
		"/api/project/$projectId": {
			id: "/api/project/$projectId";
			path: "/api/project/$projectId";
			fullPath: "/api/project/$projectId";
			preLoaderRoute: import("@tanstack/react-router").AnyRoute;
			parentRoute: import("@tanstack/react-router").AnyRoute;
		};
	}
}
