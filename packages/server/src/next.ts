import type { SharingResourceConfigurations } from "@rolebook/sharing";
import { createSharingHandler } from "./handler.js";
import type { SharingHandlerOptions } from "./options.js";

export function createSharingRouteHandlers<TResources extends SharingResourceConfigurations>(
	options: SharingHandlerOptions<TResources>,
): {
	readonly POST: (request: Request) => Promise<Response>;
	readonly OPTIONS: (request: Request) => Promise<Response>;
} {
	const handler = createSharingHandler(options);
	return Object.freeze({
		POST: handler,
		OPTIONS: handler,
	});
}
