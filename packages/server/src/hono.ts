import type { SharingResourceConfigurations, TenantContext } from "@rolebook/sharing";
import type { Context, Env } from "hono";
import { createSharingHandler } from "./handler.js";
import type { SharingHandlerOptions } from "./options.js";

export interface SharingHonoOptions<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
	E extends Env = Env,
> extends Omit<SharingHandlerOptions<TResources>, "getContext" | "onInternalError"> {
	readonly getContext: (
		context: Context<E>,
	) => TenantContext | undefined | Promise<TenantContext | undefined>;
	readonly onInternalError?: (error: unknown, context: Context<E>) => void;
}

export function createSharingHonoHandler<
	TResources extends SharingResourceConfigurations,
	E extends Env = Env,
>(options: SharingHonoOptions<TResources, E>): (context: Context<E>) => Promise<Response> {
	const contexts = new WeakMap<Request, Context<E>>();
	const { getContext, onInternalError, ...rest } = options;
	const handler = createSharingHandler({
		...rest,
		getContext(request) {
			const context = contexts.get(request);
			if (!context) throw new Error("Hono context missing");
			return getContext(context);
		},
		onInternalError(error, request) {
			const context = contexts.get(request);
			if (!context || onInternalError === undefined) {
				console.error(error);
				return;
			}
			return onInternalError(error, context);
		},
	});
	return (context) => {
		contexts.set(context.req.raw, context);
		return handler(context.req.raw);
	};
}
