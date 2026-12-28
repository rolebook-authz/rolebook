import { createRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { createQueryClient } from "./client/query-client.ts";
import { createScopeSession, type ScopeSession } from "./client/scope-session.ts";
import { NotFoundPage } from "./components/Notice.tsx";
import { routeTree } from "./routeTree.gen.ts";

/** Start calls this for every server request and once in the browser. */
export function getRouter() {
	const queryClient = createQueryClient();
	const session: ScopeSession = createScopeSession(queryClient, {
		clearCache: () => router.clearCache(),
		invalidate: (options) => router.invalidate(options),
	});
	const router = createRouter({
		routeTree,
		context: { queryClient, session },
		defaultNotFoundComponent: NotFoundPage,
		scrollRestoration: true,
	});
	setupRouterSsrQueryIntegration({ router, queryClient });
	return router;
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
