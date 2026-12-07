import Fastify from "fastify";
import { definePolicy, trustedResource } from "../src/index.js";
import { createRolebookMiddleware, type RolebookRequest } from "../src/middleware/fastify.js";
const policy = definePolicy({
	resources: { document: { actions: ["read", "update"] } },
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});
const middleware = createRolebookMiddleware({
	policy,
	getBinding: () => ({ subject: { type: "user", id: "alice" }, assignments: [] }),
});
const resource = trustedResource({ type: "document", id: "one" });
const app = Fastify();
app.setErrorHandler(middleware.onError);
app.get(
	"/",
	{ preHandler: middleware.requirePermission({ permission: "document:read", resource }) },
	async (request: RolebookRequest<typeof policy>) => {
		request.authorization?.enforce({ permission: "document:read", resource });
		// @ts-expect-error Unknown permission remains rejected downstream.
		request.authorization?.check({ permission: "document:destroy", resource });
		return { ok: true };
	},
);
// @ts-expect-error Unknown permission rejected at route declaration.
middleware.requirePermission({ permission: "document:destroy", resource });
