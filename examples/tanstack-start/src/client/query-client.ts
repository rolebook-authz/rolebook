import { QueryClient } from "@tanstack/react-query";

/**
 * A new cache. `getRouter()` calls this once per server request and once per browser page, so two
 * people rendered at the same moment never share one. Never keep a `QueryClient` at module level.
 */
export function createQueryClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: {
				// Long enough not to repeat the server render's read. After it, returning to the tab reads
				// again, and that is when a revoked document disappears from an open page.
				staleTime: 5_000,
				retry: false,
			},
		},
	});
}
