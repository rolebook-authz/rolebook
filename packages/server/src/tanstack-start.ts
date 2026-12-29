import type { SharingResourceConfigurations } from "@rolebook/sharing";
import { createResponseHeaders } from "./core.js";
import { createSharingHandler } from "./handler.js";
import type { SharingHandlerOptions } from "./options.js";
import { errorResponse } from "./respond.js";

/**
 * `ANY` rather than `POST` and `OPTIONS`: TanStack Start renders the app for a method the route does
 * not handle, so the handler must receive every method to answer 405 itself.
 */
export function createSharingRouteHandlers<TResources extends SharingResourceConfigurations>(
	options: SharingHandlerOptions<TResources>,
): {
	readonly ANY: (context: { readonly request: Request }) => Promise<Response>;
} {
	const handler = createSharingHandler(options);
	return Object.freeze({
		ANY: async (context: { readonly request: Request }) => {
			const request: unknown = context?.request;
			if (!(request instanceof Request)) {
				return errorResponse(400, "INVALID_REQUEST", "Invalid request", createResponseHeaders());
			}
			return handler(request);
		},
	});
}
