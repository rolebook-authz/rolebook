import { expect, test } from "bun:test";
import { createSharingRouteHandlers } from "../src/next.js";
import { createFixture, project } from "./fixture.js";
import { operationUrl } from "./harness.js";

test("POST and OPTIONS are one frozen handler", async () => {
	const fixture = createFixture();
	const handlers = createSharingRouteHandlers({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => fixture.context({ type: "user", id: "owner" }),
	});
	expect(handlers.POST).toBe(handlers.OPTIONS);
	expect(Object.isFrozen(handlers)).toBe(true);
	const response = await handlers.POST(
		new Request(operationUrl("sharing.authorize"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ resource: project, action: "read" }),
		}),
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ allowed: true, code: "ALLOWED" });
});
