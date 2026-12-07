import type {
	ResourceSharing,
	SharingResourceConfigurations,
	TenantContext,
} from "@rolebook/sharing";
import type { DelegatedDispatchHandler } from "./delegated.js";

export interface SharingCorsOptions {
	readonly origins: readonly string[];
	/** Default ["content-type"]. */
	readonly allowHeaders?: readonly string[];
	/** Default false. */
	readonly credentials?: boolean;
	/** Default 600, integer 0..86400. */
	readonly maxAgeSeconds?: number;
}

export interface SharingHandlerOptions<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
> {
	readonly delegatedDispatch?: DelegatedDispatchHandler;
	readonly sharing: ResourceSharing<TResources>;
	/**
	 * Trusted server-side session lookup. Must not read the request body. `undefined`, `null`, or a
	 * value without a non-empty `tenantId` and an `actor` with a non-empty `type` and `id` → 401.
	 */
	readonly getContext: (
		request: Request,
	) => TenantContext | null | undefined | Promise<TenantContext | null | undefined>;
	/** Default "". */
	readonly basePath?: string;
	/** Default []. */
	readonly allowedOrigins?: readonly string[];
	readonly cors?: SharingCorsOptions;
	/** Default DEFAULT_MAX_BODY_BYTES, integer 1..1_048_576. */
	readonly maxBodyBytes?: number;
	/** Defaults to console.error. Its own failures, sync or async, are swallowed. */
	readonly onInternalError?: (error: unknown, request: Request) => void;
}
