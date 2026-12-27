import { createMiddleware } from "@tanstack/react-start";
import { admit, type Refusal } from "../server/admission.server.ts";
import { getRuntime } from "../server/runtime.server.ts";
import { serverOnly } from "../server/server-only.server.ts";

const STATUS: Readonly<Record<Refusal, number>> = {
	unauthenticated: 401,
	no_organization: 403,
	stale_scope: 409,
};

/**
 * Request middleware for server routes that answer plain HTTP. A refusal is a thrown `Response`,
 * which the HTTP client receives as it is. Do not put it on a server function that a loader calls:
 * there the refusal has to be data (see `src/functions/admission.ts`).
 */
export const requireTenant = createMiddleware().server(async ({ next, request }) => {
	serverOnly("server-only:request-middleware");
	const admission = await admit(getRuntime(), request.headers);
	if (!admission.admitted)
		throw Response.json(
			{ error: { code: admission.reason.toUpperCase() } },
			{ status: STATUS[admission.reason], headers: { "cache-control": "no-store" } },
		);
	// Always set, so an earlier value under the same key never survives.
	return next({ context: { tenant: admission.tenant } });
});
