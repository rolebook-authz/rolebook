import { expect, test } from "bun:test";
import { createSharingHandler } from "../src/index.js";
import { createFixture, project } from "./fixture.js";
import { handlerFor, operationUrl } from "./harness.js";

function headersOf(response: Response): Record<string, string> {
	return Object.fromEntries(
		[...response.headers.entries()].map(([key, value]) => [key.toLowerCase(), value]),
	);
}

test("CORS is off until it is configured", async () => {
	const handler = handlerFor(createFixture());
	const options = await handler(
		new Request(operationUrl("sharing.authorize"), {
			method: "OPTIONS",
			headers: { origin: "https://ui.example" },
		}),
	);
	expect(options.status).toBe(405);
	expect(options.headers.get("allow")).toBe("POST");
});

test("a configured origin receives preflight and response headers", async () => {
	const fixture = createFixture();
	const open = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => fixture.context({ type: "user", id: "owner" }),
		cors: { origins: ["https://ui.example"] },
	});
	const preflight = await open(
		new Request(operationUrl("sharing.authorize"), {
			method: "OPTIONS",
			headers: { origin: "https://ui.example", "access-control-request-method": "POST" },
		}),
	);
	expect(preflight.status).toBe(204);
	expect(await preflight.text()).toBe("");
	expect(headersOf(preflight)).toEqual({
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"access-control-allow-origin": "https://ui.example",
		"access-control-allow-methods": "POST",
		"access-control-allow-headers": "content-type",
		"access-control-max-age": "600",
		vary: "Origin",
	});

	const reflected = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => fixture.context({ type: "user", id: "owner" }),
		cors: {
			origins: ["https://ui.example"],
			credentials: true,
			allowHeaders: ["content-type", "x-request-id"],
			maxAgeSeconds: 60,
		},
	});
	const custom = await reflected(
		new Request(operationUrl("sharing.authorize"), {
			method: "OPTIONS",
			headers: { origin: "https://ui.example" },
		}),
	);
	expect(custom.headers.get("access-control-allow-credentials")).toBe("true");
	expect(custom.headers.get("access-control-allow-headers")).toBe("content-type, x-request-id");
	expect(custom.headers.get("access-control-max-age")).toBe("60");

	const foreign = await open(
		new Request(operationUrl("sharing.authorize"), {
			method: "OPTIONS",
			headers: { origin: "https://other.example" },
		}),
	);
	expect(foreign.status).toBe(405);
	expect(foreign.headers.get("allow")).toBe("POST, OPTIONS");

	const posted = await open(
		new Request(operationUrl("sharing.authorize"), {
			method: "POST",
			headers: { origin: "https://ui.example", "content-type": "application/json" },
			body: JSON.stringify({ resource: project, action: "read" }),
		}),
	);
	expect(posted.status).toBe(200);
	expect(posted.headers.get("access-control-allow-origin")).toBe("https://ui.example");
	expect(posted.headers.get("vary")).toBe("Origin");

	const refused = await open(
		new Request(operationUrl("sharing.authorize"), {
			method: "POST",
			headers: { origin: "https://evil.example", "content-type": "application/json" },
			body: "{}",
		}),
	);
	expect(refused.status).toBe(403);
	expect(refused.headers.get("access-control-allow-origin")).toBeNull();
	expect(refused.headers.get("vary")).toBeNull();
	expect(refused.headers.get("access-control-allow-credentials")).toBeNull();
});
