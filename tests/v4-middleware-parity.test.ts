import { describe, expect, test } from "bun:test";
import express, { type ErrorRequestHandler } from "express";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { Hono } from "hono";
import { createAuthorizer, definePolicy, trustedResource } from "../src";
import { createRolebookMiddleware as createExpress } from "../src/middleware/express";
import { createRolebookMiddleware as createFastify } from "../src/middleware/fastify";
import { createRolebookMiddleware as createHono } from "../src/middleware/hono";

const policy = definePolicy({
	resources: { document: { actions: ["read"] } },
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		viewer: { scope: "document", rules: [] },
	},
});
const subject = { type: "user", id: "alice" };
const binding = (role: "reader" | "viewer") => ({
	subject,
	assignments: [
		{
			subject,
			role,
			scope: { resource: { type: "document", id: "one" }, appliesTo: "self" as const },
		},
	],
});
const check = {
	permission: "document:read" as const,
	resource: trustedResource({ type: "document", id: "one" }),
};
const enforceDenied = () => createAuthorizer(policy).bind(binding("viewer")).enforce(check);

/** An error whose `instanceof` check throws, as a hostile or broken downstream error can. */
function hostileError(): object {
	return new Proxy(
		{},
		{
			getPrototypeOf() {
				throw new Error("classification trap");
			},
		},
	);
}

async function serve(app: ReturnType<typeof express>, run: (url: string) => Promise<void>) {
	const server = app.listen(0, "127.0.0.1");
	await new Promise<void>((resolve) => server.once("listening", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing address");
	try {
		await run(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
			server.closeAllConnections();
		});
	}
}

describe("a responder that never replies fails closed in every adapter", () => {
	test("express answers 500 through the error pipeline instead of leaving the request open", async () => {
		const failures: unknown[] = [];
		const absent = createExpress({
			policy,
			getBinding: () => undefined,
			onUnauthorized: () => undefined,
		});
		const denied = createExpress({
			policy,
			getBinding: () => binding("viewer"),
			onForbidden: async (_request, response) => {
				response.status(403);
			},
		});
		const app = express();
		app.get("/absent", absent.requirePermission(check), (_request, response) => {
			response.send("wrong");
		});
		app.get("/denied", denied.requirePermission(check), (_request, response) => {
			response.send("wrong");
		});
		app.get("/enforce", () => {
			enforceDenied();
		});
		const fallback: ErrorRequestHandler = (error, _request, response, _next) => {
			failures.push(error);
			response.status(500).send("failure");
		};
		app.use(denied.onError, fallback);
		await serve(app, async (url) => {
			for (const path of ["absent", "denied", "enforce"]) {
				const response = await fetch(`${url}/${path}`, { signal: AbortSignal.timeout(2_000) });
				expect(response.status).toBe(500);
				expect(await response.text()).toBe("failure");
			}
		});
		expect(failures.map((error) => (error as Error).message)).toEqual(
			Array.from({ length: 3 }, () => "Rolebook authorization responder must finish the response"),
		);
	});

	test("hono answers 500 and reports the responder, never reaching the route", async () => {
		const reported: unknown[] = [];
		const options = { policy, onInternalError: (error: unknown) => reported.push(error) };
		const absent = createHono({
			...options,
			getBinding: () => undefined,
			onUnauthorized: (() => undefined) as never,
		});
		const denied = createHono({
			...options,
			getBinding: () => binding("viewer"),
			onForbidden: (async () => "Forbidden") as never,
		});
		const app = new Hono();
		app.onError(denied.onError);
		app.get("/absent", absent.requirePermission(check), (context) => context.text("wrong"));
		app.get("/denied", denied.requirePermission(check), (context) => context.text("wrong"));
		app.get("/enforce", () => {
			enforceDenied();
			return new Response("wrong");
		});
		for (const path of ["/absent", "/denied", "/enforce"]) {
			const response = await app.request(path);
			expect(response.status).toBe(500);
			expect(await response.text()).toBe("Internal Server Error");
		}
		const messages = reported.map((error) => (error as Error).message);
		expect(messages.filter((message) => message.includes("must return a Response"))).toHaveLength(
			3,
		);
	});
});

describe("error classification cannot be hijacked by the error itself", () => {
	test("express passes the original error on when classifying it throws", async () => {
		const middleware = createExpress({ policy, getBinding: () => binding("reader") });
		const error = hostileError();
		const forwarded: unknown[] = [];
		await middleware.onError(
			error,
			{} as never,
			{ headersSent: false } as never,
			((value: unknown) => forwarded.push(value)) as never,
		);
		expect(forwarded).toHaveLength(1);
		expect(forwarded[0] === error).toBe(true);
	});

	test("fastify rethrows the original error when classifying it throws", async () => {
		const middleware = createFastify({ policy, getBinding: () => binding("reader") });
		const error = hostileError();
		let rethrown: unknown;
		try {
			await middleware.onError(error, {} as FastifyRequest, { sent: false } as FastifyReply);
		} catch (caught) {
			rethrown = caught;
		}
		expect(rethrown === error).toBe(true);
	});

	test("hono reports the original error and answers 500", async () => {
		const reported: unknown[] = [];
		const middleware = createHono({
			policy,
			getBinding: () => binding("reader"),
			onInternalError: (error) => reported.push(error),
		});
		const error = hostileError();
		const app = new Hono();
		app.get("/", (context) => middleware.onError(error, context));
		const response = await app.request("/");
		expect(response.status).toBe(500);
		expect(reported[0] === error).toBe(true);
	});

	test("an authorization error is still answered by the forbidden responder everywhere", async () => {
		const expressApp = express();
		const expressMiddleware = createExpress({ policy, getBinding: () => binding("reader") });
		expressApp.get("/", () => {
			enforceDenied();
		});
		expressApp.use(expressMiddleware.onError);
		await serve(expressApp, async (url) => {
			expect((await fetch(url)).status).toBe(403);
		});

		const fastifyApp = Fastify();
		fastifyApp.setErrorHandler(
			createFastify({ policy, getBinding: () => binding("reader") }).onError,
		);
		fastifyApp.get("/", async () => enforceDenied());
		try {
			expect((await fastifyApp.inject("/")).statusCode).toBe(403);
		} finally {
			await fastifyApp.close();
		}

		const honoApp = new Hono();
		honoApp.onError(createHono({ policy, getBinding: () => binding("reader") }).onError);
		honoApp.get("/", () => {
			enforceDenied();
			return new Response("wrong");
		});
		expect((await honoApp.request("/")).status).toBe(403);
	});
});

describe("trusted decision evidence", () => {
	for (const surface of [
		"core",
		"middleware.hono",
		"middleware.express",
		"middleware.fastify",
	] as const) {
		test(surface, async () => {
			const events: import("../src").DecisionEvent[] = [];
			const decisionTelemetry = {
				tenant: () => "trusted",
				sink: {
					append: (event: import("../src").DecisionEvent) => {
						events.push(event);
					},
				},
			};
			let invalid = false;
			const getBinding = () => ({
				...binding("reader"),
				context: { tenantId: "request" },
				subject: invalid
					? ({} as typeof subject)
					: { ...subject, attributes: { tenantId: "request" } },
			});
			const options = { policy, getBinding, decisionTelemetry };
			let metrics: import("../src").DecisionTelemetryMetrics | undefined;
			if (surface === "core") {
				const auth = createAuthorizer(policy, { decisionTelemetry });
				metrics = auth.decisionTelemetryMetrics;
				expect(auth.bind(getBinding()).check(check).allowed).toBe(true);
				invalid = true;
				expect(auth.bind(getBinding()).check(check).code).toBe("INVALID_SUBJECT");
			} else if (surface === "middleware.hono") {
				const app = new Hono();
				const mw = createHono(options);
				metrics = mw.decisionTelemetryMetrics;
				app.get("/", mw.requirePermission(check), (c) => c.text("ok"));
				expect((await app.request("/")).status).toBe(200);
				invalid = true;
				expect((await app.request("/")).status).toBe(403);
			} else if (surface === "middleware.fastify") {
				const app = Fastify();
				const mw = createFastify(options);
				metrics = mw.decisionTelemetryMetrics;
				app.get("/", { preHandler: mw.requirePermission(check) }, async () => "ok");
				try {
					expect((await app.inject("/")).statusCode).toBe(200);
					invalid = true;
					expect((await app.inject("/")).statusCode).toBe(403);
				} finally {
					await app.close();
				}
			} else {
				const app = express();
				const mw = createExpress(options);
				metrics = mw.decisionTelemetryMetrics;
				app.get("/", mw.requirePermission(check), (_req, res) => res.send("ok"));
				await serve(app, async (url) => {
					expect((await fetch(url)).status).toBe(200);
					invalid = true;
					expect((await fetch(url)).status).toBe(403);
				});
			}
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({
				surface,
				actor: subject,
				tenantId: "trusted",
				outcome: "allowed",
				resource: check.resource.ref,
			});
			expect(metrics?.unattributedDenialCount).toBe(1);
		});
	}
});
