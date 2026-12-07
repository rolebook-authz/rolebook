import { DEFAULT_MAX_BODY_BYTES, isSharingOperation, type SharingOperation } from "@rolebook/http";
import type { SharingResourceConfigurations, TenantContext } from "@rolebook/sharing";
import { safeReport } from "@rolebook/sharing/internal/delegation";
import { createResponseHeaders, isJsonContentType } from "./core.js";
import { csrfAllowed } from "./csrf.js";
import type { SharingCorsOptions, SharingHandlerOptions } from "./options.js";
import { errorResponse } from "./respond.js";
import { buildSharingCore, defaultReporter } from "./sharing-core.js";

const ORIGIN_MESSAGE = "origins must be serialized origins such as https://app.example.com";

function assertOrigin(entry: string): void {
	let origin: string;
	try {
		origin = new URL(entry).origin;
	} catch {
		throw new TypeError(ORIGIN_MESSAGE);
	}
	if (origin !== entry) throw new TypeError(ORIGIN_MESSAGE);
}

interface ResolvedCors {
	readonly origins: ReadonlySet<string>;
	readonly allowHeaders: readonly string[];
	readonly credentials: boolean;
	readonly maxAgeSeconds: number;
}

function resolveCors(cors: SharingCorsOptions): ResolvedCors {
	const origins = Object.freeze([...cors.origins]);
	for (const origin of origins) assertOrigin(origin);
	const allowHeaders = Object.freeze([...(cors.allowHeaders ?? ["content-type"])]);
	for (const header of allowHeaders) {
		if (!/^[A-Za-z0-9-]+$/.test(header)) throw new TypeError("allowHeaders must be header names");
	}
	const maxAgeSeconds = cors.maxAgeSeconds ?? 600;
	if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 0 || maxAgeSeconds > 86_400) {
		throw new TypeError("maxAgeSeconds must be an integer from 0 to 86400");
	}
	return Object.freeze({
		origins: new Set(origins),
		allowHeaders,
		credentials: cors.credentials === true,
		maxAgeSeconds,
	});
}

function applyCors(headers: Headers, request: Request, cors: ResolvedCors | undefined): void {
	if (!cors) return;
	const origin = request.headers.get("origin");
	if (origin === null || !cors.origins.has(origin)) return;
	headers.set("access-control-allow-origin", origin);
	headers.set("vary", "Origin");
	if (cors.credentials) headers.set("access-control-allow-credentials", "true");
}

function baseHeaders(request: Request, cors: ResolvedCors | undefined): Headers {
	const headers = createResponseHeaders();
	applyCors(headers, request, cors);
	return headers;
}

function preflight(request: Request, cors: ResolvedCors): Response {
	const headers = baseHeaders(request, cors);
	headers.set("access-control-allow-methods", "POST");
	headers.set("access-control-allow-headers", cors.allowHeaders.join(", "));
	headers.set("access-control-max-age", String(cors.maxAgeSeconds));
	return new Response(null, { status: 204, headers });
}

export function createSharingHandler<TResources extends SharingResourceConfigurations>(
	options: SharingHandlerOptions<TResources>,
): (request: Request) => Promise<Response> {
	const sharing = options.sharing;
	if (typeof sharing?.forTenant !== "function")
		throw new TypeError("sharing must be a ResourceSharing");
	if (typeof options.getContext !== "function")
		throw new TypeError("getContext must be a function");
	const basePath = options.basePath ?? "";
	if (!/^(?:\/[A-Za-z0-9._~-]+)*$/.test(basePath)) {
		throw new TypeError('basePath must be "" or start with "/" and not end with "/"');
	}
	const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 1_048_576) {
		throw new TypeError("maxBodyBytes must be an integer from 1 to 1048576");
	}
	const allowedOrigins = Object.freeze([...(options.allowedOrigins ?? [])]);
	for (const origin of allowedOrigins) assertOrigin(origin);
	const cors = options.cors === undefined ? undefined : resolveCors(options.cors);
	if (options.onInternalError !== undefined && typeof options.onInternalError !== "function") {
		throw new TypeError("onInternalError must be a function");
	}
	const allowed = new Set<string>(allowedOrigins);
	if (cors) for (const origin of cors.origins) allowed.add(origin);
	const getContext = options.getContext;
	const reporter = options.onInternalError ?? defaultReporter;
	const report = (error: unknown, request: Request) => safeReport(reporter, error, request);

	// The response core over the validated values. It reads the root's inspection capability once,
	// here, exactly where the handler always read it.
	const core = buildSharingCore(sharing, maxBodyBytes, reporter, options.delegatedDispatch);

	return async (request) => {
		const headers = baseHeaders(request, cors);
		// Set once the path names sharing.explain: its failures are never reported, so neither the
		// request nor an exception from it reaches a log.
		let inspecting = false;
		try {
			const url = new URL(request.url);
			const prefix = `${basePath}/v1/`;
			const name = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
			if (!isSharingOperation(name)) {
				return errorResponse(404, "UNKNOWN_OPERATION", "Unknown operation", headers);
			}
			const operation: SharingOperation = name;
			inspecting = operation === "sharing.explain";
			const origin = request.headers.get("origin");
			if (request.method === "OPTIONS" && cors && origin !== null && cors.origins.has(origin)) {
				return preflight(request, cors);
			}
			if (request.method !== "POST") {
				headers.set("allow", cors ? "POST, OPTIONS" : "POST");
				return errorResponse(405, "METHOD_NOT_ALLOWED", "Use POST", headers);
			}
			if (!csrfAllowed(request, allowed)) {
				return errorResponse(403, "CSRF", "Cross-site request refused", headers);
			}
			if (!isJsonContentType(request.headers.get("content-type"))) {
				return errorResponse(
					415,
					"UNSUPPORTED_MEDIA_TYPE",
					"Content-Type must be application/json",
					headers,
				);
			}
			// `undefined`, `null`, and anything that is not a complete context (a missing or empty
			// tenantId or actor) are all 401: the core captures the context and refuses the rest.
			const context: TenantContext | undefined | null = await getContext(request);
			if (context === undefined || context === null) {
				return errorResponse(401, "UNAUTHENTICATED", "No authenticated tenant context", headers);
			}
			return await core.run({ operation, request, context, headers });
		} catch (error) {
			if (!inspecting) report(error, request);
			return errorResponse(500, "INTERNAL", "Internal error", headers);
		}
	};
}
