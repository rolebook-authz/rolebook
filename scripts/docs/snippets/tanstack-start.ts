// Prelude for TanStack Start snippets (prelude=tanstack-start): the application's own Better Auth
// instance, loaders and route tree, declared with their real types. The TanStack packages come from
// examples/tanstack-start, which pins them.
const { betterAuth: __betterAuth } = await import("better-auth");
const { organization: __organization } = await import("better-auth/plugins");

declare const __database: import("better-auth").BetterAuthOptions["database"];

const auth = __betterAuth({ database: __database, plugins: [__organization()] });

/** Reads Better Auth's `member` row by organization and user together. */
declare function findMember(where: {
	readonly organizationId: string;
	readonly userId: string;
}): Promise<
	{ readonly userId: string; readonly organizationId: string; readonly role: string } | undefined
>;

interface DocumentView {
	readonly id: string;
	readonly title: string;
	readonly body: string;
}

/**
 * Authorizes `read` for the tenant's actor, then reads the row by tenant and ID together. Undefined
 * for a missing document, another tenant's document and one the actor may not read.
 */
declare function readDocument(
	tenant: import("@rolebook/sharing").TenantContext,
	id: string,
): Promise<DocumentView | undefined>;

declare const sharing: import("@rolebook/sharing").ResourceSharing<
	import("@rolebook/sharing").SharingResourceConfigurations
>;

/** The generated route tree, and the paths it registers. */
declare const routeTree: import("@tanstack/react-router").AnyRoute;
type __Route<Path extends string> = {
	id: Path;
	path: Path;
	fullPath: Path;
	preLoaderRoute: import("@tanstack/react-router").AnyRoute;
	parentRoute: import("@tanstack/react-router").AnyRoute;
};
declare module "@tanstack/react-router" {
	interface FileRoutesByPath {
		"/_app": __Route<"/_app">;
		"/_app/documents/$documentId": __Route<"/_app/documents/$documentId">;
		"/api/documents/$documentId": __Route<"/api/documents/$documentId">;
		"/api/sharing/$": __Route<"/api/sharing/$">;
	}
}
