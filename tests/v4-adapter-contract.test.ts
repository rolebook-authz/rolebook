import { describe, expect, test } from "bun:test";
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import { createAuthorizer, definePolicy, trustedResource } from "../src";
import { createAuthorizationLoader } from "../src/middleware/binding";
import { createRolebookMiddleware as createExpress } from "../src/middleware/express";
import {
	createRolebookMiddleware as createFastify,
	type RolebookRequest,
} from "../src/middleware/fastify";
import { createRolebookMiddleware as createHono } from "../src/middleware/hono";

const policy = definePolicy({
	resources: { document: { actions: ["read", "update"] } },
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		viewer: { scope: "document", rules: [] },
	},
});
const subject = { type: "user", id: "alice" };
const binding = (role: "reader" | "viewer" = "reader") => ({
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
type Load = () =>
	| ReturnType<typeof binding>
	| undefined
	| Promise<ReturnType<typeof binding> | undefined>;
const fallback: ErrorRequestHandler = (_error, _request, response, _next) => {
	response.status(500).send("failure");
};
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
// The same contract runs against real framework pipelines. New adapters must supply a driver here.
for (const framework of ["hono", "express", "fastify"] as const) {
	const run = async (
		load: Load,
		options: { reuse?: boolean; stacked?: boolean; forged?: boolean },
		inspect: (request: () => Promise<Response>) => Promise<void>,
	) => {
		if (framework === "hono") {
			const app = new Hono();
			const middleware = createHono({
				policy,
				getBinding: load,
				reuseBindingPerRequest: options.reuse ?? false,
				onInternalError: () => {},
			});
			app.onError(middleware.onError);
			if (options.forged)
				app.use(async (context, next) => {
					context.set("authorization" as never, createAuthorizer(policy).bind(binding()) as never);
					await next();
				});
			app.use(middleware.requirePermission(check));
			if (options.stacked) app.use(middleware.requirePermission(check));
			app.get("/", (context) => context.text("protected"));
			await inspect(async () => app.request("/"));
		} else if (framework === "fastify") {
			const app = Fastify();
			const middleware = createFastify({
				policy,
				getBinding: load,
				reuseBindingPerRequest: options.reuse ?? false,
			});
			app.setErrorHandler(middleware.onError);
			if (options.forged)
				app.addHook("onRequest", async (request) => {
					Object.assign(request, {
						authorization: createAuthorizer(policy).bind(binding()),
						user: subject,
					});
				});
			const hooks = [middleware.requirePermission(check)];
			if (options.stacked) hooks.push(middleware.requirePermission(check));
			app.get("/", { preHandler: hooks }, async () => "protected");
			try {
				await inspect(async () => {
					const result = await app.inject({ method: "GET", url: "/" });
					return new Response(result.body, { status: result.statusCode });
				});
			} finally {
				await app.close();
			}
		} else {
			const app = express();
			const middleware = createExpress({
				policy,
				getBinding: load,
				reuseBindingPerRequest: options.reuse ?? false,
			});
			if (options.forged)
				app.use((request, response, next) => {
					Object.assign(request, {
						authorization: createAuthorizer(policy).bind(binding()),
						user: subject,
					});
					response.locals.authorization = createAuthorizer(policy).bind(binding());
					next();
				});
			app.use(middleware.requirePermission(check));
			if (options.stacked) app.use(middleware.requirePermission(check));
			app.get("/", (_request, response) => {
				response.send("protected");
			});
			app.use(middleware.onError, fallback);
			await serve(app, (url) => inspect(() => fetch(url)));
		}
	};
	describe(`${framework} shared authorization contract`, () => {
		for (const [name, load, status] of [
			["allow", () => binding(), 200],
			["deny", () => binding("viewer"), 403],
			["anonymous", () => undefined, 401],
		] as const) {
			test(name, () =>
				run(load, {}, async (request) => {
					const response = await request();
					expect(response.status).toBe(status);
					expect(await response.text()).toBe(
						status === 200
							? "protected"
							: status === 401
								? '{"error":"Unauthorized"}'
								: '{"error":"Forbidden"}',
					);
				}),
			);
		}
		test("ignores forged attached authorization", () =>
			run(
				() => binding("viewer"),
				{ forged: true, reuse: true },
				async (request) => {
					expect((await request()).status).toBe(403);
				},
			));
		test("loads each stacked check by default", async () => {
			let calls = 0;
			await run(
				() => {
					calls++;
					return binding();
				},
				{ stacked: true },
				async (request) => {
					expect((await request()).status).toBe(200);
				},
			);
			expect(calls).toBe(2);
		});
		test("reuses only within a request", async () => {
			let calls = 0;
			await run(
				async () => {
					calls++;
					await Promise.resolve();
					return binding();
				},
				{ stacked: true, reuse: true },
				async (request) => {
					const responses = await Promise.all([request(), request()]);
					expect(responses.map((r) => r.status)).toEqual([200, 200]);
				},
			);
			expect(calls).toBe(2);
		});
		test("identity changes between checks are honored by default", () => {
			let calls = 0;
			return run(
				() => binding(calls++ === 0 ? "reader" : "viewer"),
				{ stacked: true },
				async (request) => {
					expect((await request()).status).toBe(403);
				},
			);
		});
		test("concurrent identities cannot borrow one another's binding", async () => {
			let calls = 0;
			await run(
				async () => {
					const role = calls++ === 0 ? "reader" : "viewer";
					await Promise.resolve();
					return binding(role);
				},
				{ reuse: true, stacked: true },
				async (request) => {
					const statuses = (await Promise.all([request(), request()]))
						.map((response) => response.status)
						.sort();
					expect(statuses).toEqual([200, 403]);
				},
			);
			expect(calls).toBe(2);
		});
		test("async loader rejection never reaches protected handler", () =>
			run(
				async () => {
					throw new Error("database unavailable");
				},
				{},
				async (request) => {
					expect((await request()).status).toBe(500);
				},
			));
	});
}

describe("shared private binding cache", () => {
	test("shares pending work, ignores planted fields, evicts absent and rejected loads", async () => {
		let calls = 0;
		const loader = createAuthorizationLoader(
			{
				policy,
				reuseBindingPerRequest: true,
				getBinding: async (_request: object) => {
					calls++;
					if (calls === 1) return undefined;
					if (calls === 2) throw new Error("unavailable");
					return binding();
				},
			},
			"middleware.hono",
		);
		const request = { authorization: createAuthorizer(policy).bind(binding()) };
		const first = loader(request);
		expect(loader(request)).toBe(first);
		expect(await first).toBeUndefined();
		await expect(loader(request)).rejects.toThrow("unavailable");
		const authorization = await loader(request);
		expect(authorization?.check(check).allowed).toBe(true);
		expect(await loader(request)).toBe(authorization);
		expect(calls).toBe(3);
	});
});

describe("Express error pipeline", () => {
	test("forwards async resolver errors, downstream enforce and unrelated errors", async () => {
		const app = express();
		const middleware = createExpress({ policy, getBinding: () => binding() });
		app.get(
			"/resolver",
			middleware.requirePermission(async () => {
				throw new Error("resource failed");
			}),
		);
		app.get("/enforce", middleware.requirePermission(check), (_request, response) => {
			response.locals.authorization.enforce({ ...check, permission: "document:update" });
			response.send("wrong");
		});
		app.get("/other", async () => {
			throw new Error("unexpected");
		});
		app.use(middleware.onError, fallback);
		expect(middleware.onError.length).toBe(4);
		await serve(app, async (url) => {
			for (const [path, status] of [
				["resolver", 500],
				["enforce", 403],
				["other", 500],
			] as const)
				expect((await fetch(`${url}/${path}`)).status).toBe(status);
		});
	});
	test("delegates errors after headers were sent", async () => {
		const app = express();
		const middleware = createExpress({ policy, getBinding: () => binding() });
		const error = new Error("late");
		app.get("/", (_request, response, next) => {
			response.write("first");
			next(error);
		});
		app.use(middleware.onError);
		const finish: ErrorRequestHandler = (received, _request, response, _next) => {
			expect(received).toBe(error);
			response.end("last");
		};
		app.use(finish);
		await serve(app, async (url) => {
			expect(await (await fetch(url)).text()).toBe("firstlast");
		});
	});
	test("custom responses and rejected custom forbidden reach native error pipeline", async () => {
		const app = express();
		const absent = createExpress({
			policy,
			getBinding: () => undefined,
			onUnauthorized: async (_request, response) => {
				response.status(418).end();
			},
		});
		const denied = createExpress({
			policy,
			getBinding: () => binding("viewer"),
			onForbidden: async () => {
				throw new Error("response failed");
			},
		});
		app.get("/absent", absent.requirePermission(check));
		app.get("/denied", denied.requirePermission(check));
		app.get("/enforce", () => {
			createAuthorizer(policy).bind(binding("viewer")).enforce(check);
		});
		app.use(denied.onError, fallback);
		await serve(app, async (url) => {
			expect((await fetch(`${url}/absent`)).status).toBe(418);
			expect((await fetch(`${url}/denied`)).status).toBe(500);
			expect((await fetch(`${url}/enforce`)).status).toBe(500);
		});
	});
	test("overlapping checks share one pending load", async () => {
		let calls = 0;
		const app = express();
		const middleware = createExpress({
			policy,
			reuseBindingPerRequest: true,
			getBinding: async () => {
				calls++;
				await Promise.resolve();
				return binding();
			},
		});
		const checkHandler = middleware.requirePermission(async () => check);
		const overlap: RequestHandler = async (request, response) => {
			let nexts = 0;
			await Promise.all([
				checkHandler(request, response, () => {
					nexts++;
				}),
				checkHandler(request, response, () => {
					nexts++;
				}),
			]);
			response.json({ nexts });
		};
		app.get("/", overlap);
		await serve(app, async (url) => {
			expect(await (await fetch(url)).json()).toEqual({ nexts: 2 });
		});
		expect(calls).toBe(1);
	});
});

describe("Fastify lifecycle and encapsulation", () => {
	test("preHandler follows authentication and body parsing; downstream enforcement uses scoped error handler", async () => {
		const app = Fastify();
		const seen: string[] = [];
		app.setErrorHandler((_error, _request, reply) => {
			reply.code(502).send("parent");
		});
		app.register(async (protectedApp) => {
			protectedApp.addHook("onRequest", async () => {
				seen.push("authenticate");
			});
			const middleware = createFastify({
				policy,
				getBinding: () => {
					seen.push("binding");
					return binding();
				},
			});
			protectedApp.setErrorHandler(middleware.onError);
			protectedApp.post(
				"/protected",
				{
					preHandler: middleware.requirePermission(async (request) => {
						expect(request.body).toEqual({ id: "one" });
						seen.push("resource");
						return check;
					}),
				},
				async (request: RolebookRequest<typeof policy>) => {
					if (!request.authorization) throw new Error("Missing authorization output");
					request.authorization.enforce({ ...check, permission: "document:update" });
					return "wrong";
				},
			);
			protectedApp.get(
				"/resolver",
				{
					preHandler: middleware.requirePermission(async () => {
						throw new Error("resource failed");
					}),
				},
				async () => "wrong",
			);
			protectedApp.get("/unexpected", async () => {
				throw new Error("unexpected");
			});
		});
		app.register(async (sibling) => {
			sibling.get("/sibling", async () => {
				createAuthorizer(policy).bind(binding("viewer")).enforce(check);
				return "wrong";
			});
		});
		try {
			expect(
				(await app.inject({ method: "POST", url: "/protected", payload: { id: "one" } }))
					.statusCode,
			).toBe(403);
			expect(seen).toEqual(["authenticate", "binding", "resource"]);
			for (const path of ["/resolver", "/unexpected", "/sibling"]) {
				const response = await app.inject(path);
				expect(response.statusCode).toBe(502);
				expect(response.body).toBe("parent");
			}
		} finally {
			await app.close();
		}
	});
	test("already-sent replies are untouched by checks and error handling", async () => {
		const app = Fastify();
		let calls = 0;
		const middleware = createFastify({
			policy,
			getBinding: () => {
				calls++;
				return binding();
			},
		});
		app.get("/", async (request, reply) => {
			reply.send("first");
			await middleware.requirePermission(check)(request, reply);
			await middleware.onError(new Error("late"), request, reply);
		});
		try {
			const response = await app.inject("/");
			expect(response.body).toBe("first");
			expect(calls).toBe(0);
		} finally {
			await app.close();
		}
	});
	test("custom responders finish replies and failures reach parent error handlers", async () => {
		const app = Fastify();
		app.setErrorHandler((_error, _request, reply) => {
			reply.code(502).send("parent");
		});
		app.register(async (scope) => {
			const absent = createFastify({
				policy,
				getBinding: () => undefined,
				onUnauthorized: async (_request, reply) => {
					reply.code(418).send("sign in");
				},
			});
			const denied = createFastify({
				policy,
				getBinding: () => binding("viewer"),
				onForbidden: async (_request, reply) => {
					reply.code(451).send("restricted");
				},
			});
			const broken = createFastify({
				policy,
				getBinding: () => binding("viewer"),
				onForbidden: async () => {
					throw new Error("responder failed");
				},
			});
			scope.setErrorHandler(broken.onError);
			scope.get("/absent", { preHandler: absent.requirePermission(check) }, async () => "wrong");
			scope.get("/denied", { preHandler: denied.requirePermission(check) }, async () => "wrong");
			scope.get("/broken", { preHandler: broken.requirePermission(check) }, async () => "wrong");
			scope.get("/enforce", async () => {
				createAuthorizer(policy).bind(binding("viewer")).enforce(check);
				return "wrong";
			});
		});
		try {
			for (const [path, status] of [
				["absent", 418],
				["denied", 451],
				["broken", 502],
				["enforce", 502],
			] as const)
				expect((await app.inject(`/${path}`)).statusCode).toBe(status);
		} finally {
			await app.close();
		}
	});
	test("pending checks overlap and failed or absent loads are evicted on the same request", async () => {
		const app = Fastify();
		let calls = 0;
		const middleware = createFastify({
			policy,
			reuseBindingPerRequest: true,
			getBinding: async () => {
				calls++;
				if (calls === 1) return undefined;
				if (calls === 2) throw new Error("load failed");
				await Promise.resolve();
				return binding();
			},
			onUnauthorized: () => {
				throw new Error("missing");
			},
		});
		const guard = middleware.requirePermission(check);
		app.get(
			"/",
			{
				preHandler: async (request, reply) => {
					await expect(guard(request, reply)).rejects.toThrow("missing");
					await expect(guard(request, reply)).rejects.toThrow("load failed");
					await Promise.all([guard(request, reply), guard(request, reply)]);
				},
			},
			async () => "protected",
		);
		try {
			expect((await app.inject("/")).body).toBe("protected");
			expect(calls).toBe(3);
		} finally {
			await app.close();
		}
	});
	test("awaits asynchronous serialization and send hooks before checking reply completion", async () => {
		const app = Fastify();
		let protectedCalls = 0;
		let serialized = 0;
		let sent = 0;
		app.addHook("preSerialization", async (_request, _reply, payload) => {
			await new Promise<void>((resolve) => setTimeout(resolve, 1));
			serialized++;
			return payload;
		});
		app.addHook("onSend", async (_request, _reply, payload) => {
			await new Promise<void>((resolve) => setTimeout(resolve, 1));
			sent++;
			return payload;
		});
		const custom = createFastify({
			policy,
			getBinding: () => undefined,
			onUnauthorized: (_request, reply) => reply.code(418).send({ error: "sign in" }),
		});
		const awaited = createFastify({
			policy,
			getBinding: () => binding("viewer"),
			onForbidden: async (_request, reply) => {
				await reply.code(451).send({ error: "restricted" });
			},
		});
		const defaults = createFastify({ policy, getBinding: () => binding("viewer") });
		const protectedHandler = async () => {
			protectedCalls++;
			return "wrong";
		};
		app.get("/custom", { preHandler: custom.requirePermission(check) }, protectedHandler);
		app.get("/awaited", { preHandler: awaited.requirePermission(check) }, protectedHandler);
		app.get("/default", { preHandler: defaults.requirePermission(check) }, protectedHandler);
		try {
			for (const [path, status, message] of [
				["custom", 418, "sign in"],
				["awaited", 451, "restricted"],
				["default", 403, "Forbidden"],
			] as const) {
				const response = await app.inject(`/${path}`);
				expect(response.statusCode).toBe(status);
				expect(response.json<{ error: string }>()).toEqual({ error: message });
			}
			expect(protectedCalls).toBe(0);
			expect(serialized).toBe(3);
			expect(sent).toBe(3);
		} finally {
			await app.close();
		}
	});
	test("custom responders that forget to send cannot authorize a route", async () => {
		const app = Fastify();
		const absent = createFastify({
			policy,
			getBinding: () => undefined,
			onUnauthorized: () => undefined,
		});
		const denied = createFastify({
			policy,
			getBinding: () => binding("viewer"),
			onForbidden: async () => undefined,
		});
		app.setErrorHandler(denied.onError);
		app.get("/absent", { preHandler: absent.requirePermission(check) }, async () => "wrong");
		app.get("/denied", { preHandler: denied.requirePermission(check) }, async () => "wrong");
		app.get("/enforce", async () => {
			createAuthorizer(policy).bind(binding("viewer")).enforce(check);
			return "wrong";
		});
		try {
			for (const path of ["/absent", "/denied", "/enforce"])
				expect((await app.inject(path)).statusCode).toBe(500);
		} finally {
			await app.close();
		}
	});
	test("separate middleware instances never share cached authority", async () => {
		const app = Fastify();
		const allow = createFastify({
			policy,
			reuseBindingPerRequest: true,
			getBinding: () => binding(),
		});
		const deny = createFastify({
			policy,
			reuseBindingPerRequest: true,
			getBinding: () => binding("viewer"),
		});
		app.get(
			"/",
			{ preHandler: [allow.requirePermission(check), deny.requirePermission(check)] },
			async () => "wrong",
		);
		try {
			expect((await app.inject("/")).statusCode).toBe(403);
		} finally {
			await app.close();
		}
	});
});
