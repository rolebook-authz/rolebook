import { expect, test } from "bun:test";
import { createSharingHandler } from "../src/index.js";
import { createFixture, project } from "./fixture.js";
import { handlerFor, operationUrl, post } from "./harness.js";

const body = JSON.stringify({ resource: project, action: "read" });

function request(origin: Record<string, string>): Request {
	return new Request(operationUrl("sharing.authorize"), {
		method: "POST",
		headers: { "content-type": "application/json", "x-test-actor": "owner", ...origin },
		body,
	});
}

test("refuses cross-site browser requests and allows same-origin and non-browser callers", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	expect((await handler(request({ origin: "http://app.test" }))).status).toBe(200);
	expect((await handler(request({ origin: "https://evil.example" }))).status).toBe(403);
	const listed = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		allowedOrigins: ["https://evil.example"],
		getContext: (candidate) =>
			candidate.headers.get("x-test-actor") === "owner"
				? fixture.context({ type: "user", id: "owner" })
				: undefined,
	});
	expect((await listed(request({ origin: "https://evil.example" }))).status).toBe(200);
	const opaque = await handler(request({ origin: "null" }));
	expect(opaque.status).toBe(403);
	expect(await opaque.json()).toEqual({
		error: { code: "CSRF", message: "Cross-site request refused" },
	});
	expect((await handler(request({ "sec-fetch-site": "same-origin" }))).status).toBe(200);
	for (const site of ["same-site", "cross-site", "none"]) {
		expect((await handler(request({ "sec-fetch-site": site }))).status).toBe(403);
	}
	expect(
		(await post(handler, "owner", "sharing.authorize", { resource: project, action: "read" }))
			.status,
	).toBe(200);
});
