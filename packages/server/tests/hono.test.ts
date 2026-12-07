import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { createSharingHonoHandler } from "../src/hono.js";
import { createFixture, project } from "./fixture.js";

test("the Hono adapter authorizes with the Hono context", async () => {
	const fixture = createFixture();
	const app = new Hono();
	let raw: Request | undefined;
	app.all(
		"/api/sharing/*",
		createSharingHonoHandler({
			basePath: "/api/sharing",
			sharing: fixture.sharing,
			getContext: (context) => {
				raw = context.req.raw;
				expect(context.req.raw).toBeInstanceOf(Request);
				const actor = context.req.header("x-test-actor");
				return actor === "owner" ? fixture.context({ type: "user", id: "owner" }) : undefined;
			},
		}),
	);
	const response = await app.request("http://app.test/api/sharing/v1/sharing.authorize", {
		method: "POST",
		headers: { "content-type": "application/json", "x-test-actor": "owner" },
		body: JSON.stringify({ resource: project, action: "read" }),
	});
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ allowed: true, code: "ALLOWED" });
	expect(raw?.headers.get("x-test-actor")).toBe("owner");
});

test("a throwing getContext is reported with the same Hono context", async () => {
	const fixture = createFixture();
	const app = new Hono();
	const thrown = new Error("missing session");
	let seen: { error: unknown; same: boolean } | undefined;
	let marker: unknown;
	app.use("*", async (context, next) => {
		marker = context;
		await next();
	});
	app.all(
		"/api/sharing/*",
		createSharingHonoHandler({
			basePath: "/api/sharing",
			sharing: fixture.sharing,
			getContext: () => {
				throw thrown;
			},
			onInternalError: (error, context) => {
				seen = { error, same: context === marker };
			},
		}),
	);
	const response = await app.request("http://app.test/api/sharing/v1/sharing.authorize", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{}",
	});
	expect(response.status).toBe(500);
	expect(seen).toEqual({ error: thrown, same: true });
});

test("omitting onInternalError reports through console.error", async () => {
	const fixture = createFixture();
	const app = new Hono();
	const spy = spyOn(console, "error").mockImplementation(() => {});
	app.all(
		"/api/sharing/*",
		createSharingHonoHandler({
			basePath: "/api/sharing",
			sharing: fixture.sharing,
			getContext: () => {
				throw new Error("missing session");
			},
		}),
	);
	expect(
		(
			await app.request("http://app.test/api/sharing/v1/sharing.authorize", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			})
		).status,
	).toBe(500);
	expect(spy).toHaveBeenCalled();
	spy.mockRestore();
});

test("an async rejecting reporter stays contained when getContext throws", async () => {
	const fixture = createFixture();
	const app = new Hono();
	app.all(
		"/api/sharing/*",
		createSharingHonoHandler({
			basePath: "/api/sharing",
			sharing: fixture.sharing,
			getContext: () => {
				throw new Error("missing session");
			},
			onInternalError: async () => {
				throw new Error("reporter failure");
			},
		}),
	);
	const response = await app.request("http://app.test/api/sharing/v1/sharing.authorize", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{}",
	});
	expect(response.status).toBe(500);
	expect(await response.json()).toEqual({
		error: { code: "INTERNAL", message: "Internal error" },
	});
	// Bun fails the active test if a rejected reporter promise remains unhandled.
	await new Promise<void>((resolve) => setImmediate(resolve));
});
