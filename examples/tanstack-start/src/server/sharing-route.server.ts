/** The Sharing HTTP API's handlers for `src/routes/api/sharing/$.ts`. */
import { createSharingRouteHandlers } from "@rolebook/server/tanstack-start";
import { admit } from "./admission.server.ts";
import { CORS_ORIGIN_ENV, parseOrigin } from "./config.server.ts";
import { getRuntime } from "./runtime.server.ts";
import { withoutInvitations } from "./sharing.server.ts";

const runtime = getRuntime();
const corsOrigin = process.env[CORS_ORIGIN_ENV];

export const sharingHandlers = createSharingRouteHandlers({
	basePath: "/api/sharing",
	sharing: withoutInvitations(runtime.sharing),
	async getContext(request) {
		const admission = await admit(runtime, request.headers);
		// Every ordinary refusal is `undefined`, which the handler answers with 401. Throwing would
		// be reported as an internal error.
		return admission.admitted ? admission.tenant : undefined;
	},
	...(corsOrigin === undefined
		? {}
		: { cors: { origins: [parseOrigin(CORS_ORIGIN_ENV, corsOrigin)] } }),
});
