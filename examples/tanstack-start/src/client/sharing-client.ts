import { createSharingClient } from "@rolebook/client";
import { scopeHeaders, type ViewScope } from "../shared/scope.ts";

/**
 * The Sharing client of one view. Its requests name the scope the view was made for, so the server
 * refuses them once the session has changed. A 401 means exactly that, or a session that ended.
 */
export function createScopedSharingClient(options: {
	readonly scope: ViewScope;
	readonly onRefused: () => void;
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
}) {
	const send = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
	return createSharingClient({
		baseUrl: "/api/sharing",
		headers: scopeHeaders(options.scope),
		async fetch(input, init) {
			const response = await send(input, init);
			if (response.status === 401) options.onRefused();
			return response;
		},
	});
}
