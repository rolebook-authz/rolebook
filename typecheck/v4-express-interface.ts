import express, { type Request, type Response } from "express";
import { definePolicy, trustedResource } from "../src/index.js";
import { createRolebookMiddleware, type RolebookLocals } from "../src/middleware/express.js";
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
const app = express();
app.get(
	"/",
	middleware.requirePermission({ permission: "document:read", resource }),
	(_request: Request, response: Response<unknown, RolebookLocals<typeof policy>>) => {
		response.locals.authorization.enforce({ permission: "document:read", resource });
		// @ts-expect-error Unknown permission remains rejected downstream.
		response.locals.authorization.check({ permission: "document:destroy", resource });
		response.json({ ok: true });
	},
);
app.use(middleware.onError);
// @ts-expect-error Unknown permission rejected at route declaration.
middleware.requirePermission({ permission: "document:destroy", resource });
