import { expect, test } from "bun:test";
import type { SharingHandlerOptions } from "../src/index.js";
import { createSharingRouteHandlers } from "../src/tanstack-start.js";
import { createFixture, project } from "./fixture.js";
import { actorsOf, handlerFor, operationUrl } from "./harness.js";

type Fixture = ReturnType<typeof createFixture>;

function routeFor(fixture: Fixture, options: Partial<SharingHandlerOptions> = {}) {
	const actors = actorsOf(fixture);
	return createSharingRouteHandlers({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: (request) => actors.get(request.headers.get("x-test-actor") ?? ""),
		...options,
	});
}

async function snapshot(response: Response) {
	return {
		status: response.status,
		headers: Object.fromEntries(response.headers.entries()),
		body: await response.text(),
	};
}

test("returns one frozen ANY handler", () => {
	const handlers = routeFor(createFixture());
	expect(Object.keys(handlers)).toEqual(["ANY"]);
	expect(Object.isFrozen(handlers)).toBe(true);
});

test("constructs the sharing handler once, when the route is created", async () => {
	const fixture = createFixture();
	let reads = 0;
	const actors = actorsOf(fixture);
	const options: SharingHandlerOptions = {
		sharing: fixture.sharing,
		getContext: () => actors.get("owner"),
		get basePath() {
			reads += 1;
			return "/api/sharing";
		},
	};
	const handlers = createSharingRouteHandlers(options);
	// createSharingHandler reads each option once per construction.
	expect(reads).toBe(1);
	for (let call = 0; call < 2; call += 1) {
		const response = await handlers.ANY({
			request: new Request(operationUrl("sharing.authorize"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ resource: project, action: "read" }),
			}),
		});
		expect(response.status).toBe(200);
	}
	expect(reads).toBe(1);
});

test("invalid options throw when the route is created", () => {
	expect(() => routeFor(createFixture(), { basePath: "api/sharing/" })).toThrow(TypeError);
});

test("a context without a Request is refused before getContext", async () => {
	let contexts = 0;
	const { ANY } = routeFor(createFixture(), {
		getContext: () => {
			contexts += 1;
			return undefined;
		},
	});
	const lookalike = {
		method: "POST",
		url: operationUrl("sharing.authorize"),
		headers: new Headers(),
	};
	for (const context of [
		undefined,
		null,
		"context",
		1,
		true,
		{},
		{ request: undefined },
		{ request: null },
		{ request: operationUrl("sharing.authorize") },
		{ request: lookalike },
		new Request(operationUrl("sharing.authorize"), { method: "POST" }),
	]) {
		const response = await ANY(context as unknown as { request: Request });
		expect(await snapshot(response)).toEqual({
			status: 400,
			headers: {
				"cache-control": "no-store",
				"content-type": "application/json; charset=utf-8",
				"x-content-type-options": "nosniff",
			},
			body: '{"error":{"code":"INVALID_REQUEST","message":"Invalid request"}}',
		});
	}
	expect(contexts).toBe(0);
});

test("other methods on a known operation answer 405 with Allow", async () => {
	const fixture = createFixture();
	const plain = routeFor(fixture);
	const cors = routeFor(fixture, { cors: { origins: ["https://ui.example"] } });
	for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
		for (const [handlers, allow] of [
			[plain, "POST"],
			[cors, "POST, OPTIONS"],
		] as const) {
			const response = await handlers.ANY({
				request: new Request(operationUrl("sharing.authorize"), { method }),
			});
			expect(response.status).toBe(405);
			expect(response.headers.get("allow")).toBe(allow);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(await response.json()).toEqual({
				error: { code: "METHOD_NOT_ALLOWED", message: "Use POST" },
			});
		}
	}
});

test("an unknown operation answers 404 for every method", async () => {
	const { ANY } = routeFor(createFixture());
	for (const method of ["GET", "POST"]) {
		const response = await ANY({ request: new Request(operationUrl("sharing.nope"), { method }) });
		expect(response.status).toBe(404);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({
			error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" },
		});
	}
});

test("POST and CORS preflight answer exactly as createSharingHandler", async () => {
	const fixture = createFixture();
	const options = { cors: { origins: ["https://ui.example"], credentials: true } };
	const { ANY } = routeFor(fixture, options);
	const direct = handlerFor(fixture, options);
	const body = JSON.stringify({ resource: project, action: "read" });
	const json = { "content-type": "application/json" };
	const cases: readonly [number, RequestInit][] = [
		[200, { method: "POST", headers: { ...json, "x-test-actor": "owner" }, body }],
		[
			200,
			{
				method: "POST",
				headers: { ...json, "x-test-actor": "owner", origin: "https://ui.example" },
				body,
			},
		],
		[401, { method: "POST", headers: json, body }],
		[403, { method: "POST", headers: { ...json, origin: "https://evil.example" }, body }],
		[
			204,
			{
				method: "OPTIONS",
				headers: { origin: "https://ui.example", "access-control-request-method": "POST" },
			},
		],
		[405, { method: "OPTIONS", headers: { origin: "https://evil.example" } }],
	];
	for (const [status, init] of cases) {
		const url = operationUrl("sharing.authorize");
		const actual = await snapshot(await ANY({ request: new Request(url, init) }));
		expect(actual.status).toBe(status);
		expect(actual).toEqual(await snapshot(await direct(new Request(url, init))));
	}
});
