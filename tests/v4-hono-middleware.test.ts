import { describe, expect, spyOn, test } from "bun:test";
import { type Context, Hono, type Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { AuthorizationError, createAuthorizer, definePolicy, trustedResource } from "../src";
import { createRolebookMiddleware, type RolebookEnv } from "../src/middleware/hono";

/** The normal run loads Hono 5. `bun run test:hono4` loads the oldest supported Hono 4. */
// Hono does not export its manifest, so the specifier is a variable that TypeScript does not resolve.
const honoManifest: string = "hono/package.json";
const { version } = (await import(honoManifest)) as { version: string };
const honoMajor = Number.parseInt(version, 10);
if (honoMajor !== 4 && honoMajor !== 5) throw new Error(`Unexpected Hono major ${honoMajor}`);

const policy = definePolicy({
	resources: { document: { actions: ["read", "update"] } },
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		viewer: { scope: "document", rules: [] },
	},
});
const subject = { type: "user", id: "user-1" } as const;
const resource = trustedResource({ type: "document", id: "document-1" });
const binding = (role: "reader" | "viewer") => ({
	subject,
	assignments: [
		{
			subject,
			role,
			scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" as const },
		},
	],
});
const readRequest = { permission: "document:read" as const, resource };

describe("v4 Hono middleware", () => {
	test("maps absent bindings to 401 and denied permissions to 403", async () => {
		const anonymous = new Hono();
		const anonymousMiddleware = createRolebookMiddleware({ policy, getBinding: () => undefined });
		anonymous.get("/documents", anonymousMiddleware.requirePermission(readRequest), (context) =>
			context.text("ok"),
		);
		const anonymousResponse = await anonymous.request("/documents");
		expect(anonymousResponse.status).toBe(401);

		const forbidden = new Hono();
		const forbiddenMiddleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("viewer"),
		});
		forbidden.get("/documents", forbiddenMiddleware.requirePermission(readRequest), (context) =>
			context.text("ok"),
		);
		const forbiddenResponse = await forbidden.request("/documents");
		expect(forbiddenResponse.status).toBe(403);
	});

	test("returns the synchronous custom unauthorized response for absent bindings", async () => {
		const app = new Hono();
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => undefined,
			onUnauthorized: (context) => context.json({ error: "Sign in required" }, 418),
		});
		app.get("/documents", middleware.requirePermission(readRequest), (context) =>
			context.text("ok"),
		);

		const response = await app.request("/documents");
		expect(response.status).toBe(418);
		expect(await response.json()).toEqual({ error: "Sign in required" });
	});

	test("awaits the asynchronous custom unauthorized response for absent bindings", async () => {
		const app = new Hono();
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => undefined,
			onUnauthorized: async (context) => {
				await Promise.resolve();
				return context.json({ error: "Session expired" }, 401);
			},
		});
		app.get("/documents", middleware.requirePermission(readRequest), (context) =>
			context.text("ok"),
		);

		const response = await app.request("/documents");
		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({ error: "Session expired" });
	});

	test("returns the synchronous custom forbidden response for denied permissions", async () => {
		const app = new Hono();
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("viewer"),
			onForbidden: (context) => context.json({ error: "Document access denied" }, 451),
		});
		app.get("/documents", middleware.requirePermission(readRequest), (context) =>
			context.text("ok"),
		);

		const response = await app.request("/documents");
		expect(response.status).toBe(451);
		expect(await response.json()).toEqual({ error: "Document access denied" });
	});

	test("awaits the asynchronous custom forbidden response for denied permissions", async () => {
		const app = new Hono();
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("viewer"),
			onForbidden: async (context) => {
				await Promise.resolve();
				return context.json({ error: "Approval required" }, 403);
			},
		});
		app.get("/documents", middleware.requirePermission(readRequest), (context) =>
			context.text("ok"),
		);

		const response = await app.request("/documents");
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: "Approval required" });
	});

	test("awaits asynchronous binding and request resolvers before entering the handler", async () => {
		let bindingLoaded = false;
		let requestLoaded = false;
		const app = new Hono<RolebookEnv<typeof policy>>();
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: async () => {
				await Promise.resolve();
				bindingLoaded = true;
				return binding("reader");
			},
		});
		app.get(
			"/documents",
			middleware.requirePermission(async () => {
				await Promise.resolve();
				requestLoaded = true;
				return readRequest;
			}),
			(context) => context.json({ bindingLoaded, requestLoaded }),
		);

		const response = await app.request("/documents");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ bindingLoaded: true, requestLoaded: true });
	});

	test("maps downstream AuthorizationError through direct sync and async forbidden handlers", async () => {
		const synchronousApp = new Hono<RolebookEnv<typeof policy>>();
		const synchronousForbiddenMiddleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("reader"),
			onForbidden: (context) => context.json({ error: "Sync approval required" }, 409),
		});
		synchronousApp.get(
			"/denied",
			synchronousForbiddenMiddleware.requirePermission(readRequest),
			(context) => {
				context.get("authorization").enforce({ permission: "document:update", resource });
				return context.text("unreachable");
			},
		);
		synchronousApp.onError(synchronousForbiddenMiddleware.onError);

		const synchronousDenied = await synchronousApp.request("/denied");
		expect(synchronousDenied.status).toBe(409);
		expect(await synchronousDenied.json()).toEqual({ error: "Sync approval required" });

		const asynchronousApp = new Hono<RolebookEnv<typeof policy>>();
		const asyncForbiddenMiddleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("reader"),
			onForbidden: async (context) => {
				await Promise.resolve();
				return context.json({ error: "Approval required" }, 451);
			},
		});
		asynchronousApp.get(
			"/denied",
			asyncForbiddenMiddleware.requirePermission(readRequest),
			(context) => {
				context.get("authorization").enforce({ permission: "document:update", resource });
				return context.text("unreachable");
			},
		);
		asynchronousApp.onError(asyncForbiddenMiddleware.onError);

		const asynchronousDenied = await asynchronousApp.request("/denied");
		expect(asynchronousDenied.status).toBe(451);
		expect(await asynchronousDenied.json()).toEqual({ error: "Approval required" });
	});

	test("preserves Hono response errors and contains unknown errors when installed directly", async () => {
		const app = new Hono<RolebookEnv<typeof policy>>();
		const middleware = createRolebookMiddleware({ policy, getBinding: () => binding("reader") });
		app.use("/http-exception", async (context, next) => {
			context.header("x-prepared-by", "middleware");
			await next();
		});
		app.get("/http-exception", () => {
			throw new HTTPException(418, {
				res: new Response("brew later", { headers: { "x-error-source": "route" } }),
			});
		});
		const unrelatedError = new Error("unrelated downstream failure");
		app.get("/boom", () => {
			throw unrelatedError;
		});
		app.onError(middleware.onError);

		const httpException = await app.request("/http-exception");
		expect(httpException.status).toBe(418);
		expect(httpException.headers.get("x-prepared-by")).toBe("middleware");
		expect(httpException.headers.get("x-error-source")).toBe("route");
		expect(await httpException.text()).toBe("brew later");

		const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const unrelated = await app.request("/boom");
			expect(unrelated.status).toBe(500);
			expect(await unrelated.text()).toBe("Internal Server Error");
			expect(consoleError).toHaveBeenCalledWith(unrelatedError);
		} finally {
			consoleError.mockRestore();
		}
	});

	test("contains hostile error classification and reports the original failure", async () => {
		const inspectionError = new Error("error inspection failed");
		const failure = () => {
			throw inspectionError;
		};
		const errors: unknown[] = [
			null,
			"primitive failure",
			Object.assign(new Error("not callable"), { getResponse: true }),
			Object.assign(new Error("invalid response"), { getResponse: () => ({ status: 200 }) }),
			Object.assign(new Error("throwing method"), { getResponse: failure }),
			Object.defineProperty(new Error("throwing accessor"), "getResponse", { get: failure }),
			new Proxy(new Error("throwing has trap"), { has: failure }),
			new Proxy(new Error("throwing prototype trap"), { getPrototypeOf: failure }),
		];
		for (const error of errors) {
			const reported: unknown[] = [];
			const middleware = createRolebookMiddleware({
				policy,
				getBinding: () => undefined,
				onInternalError: (original) => reported.push(original),
			});
			const app = new Hono();
			// Call the adapter directly because Hono itself inspects thrown values before onError.
			app.get("/", (context) => middleware.onError(error, context));
			const response = await app.request("/");
			expect(response.status).toBe(500);
			expect(await response.text()).toBe("Internal Server Error");
			expect(reported[0]).toBe(error);
			expect(reported.slice(1)).toEqual(errors.indexOf(error) >= 4 ? [inspectionError] : []);
		}
	});

	test("contains a throwing response accessor on a downstream route error", async () => {
		const reported: unknown[] = [];
		const accessorError = new Error("accessor failed");
		const error = Object.defineProperty(new Error("downstream failure"), "getResponse", {
			get() {
				throw accessorError;
			},
		});
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => undefined,
			onInternalError: (original) => reported.push(original),
		});
		const app = new Hono();
		app.onError(middleware.onError);
		app.get("/", () => {
			throw error;
		});
		expect((await app.request("/")).status).toBe(500);
		expect(reported).toEqual([error, accessorError]);
	});

	test("reports synchronous and asynchronous forbidden-handler failures with the original denial", async () => {
		const original = new AuthorizationError(
			createAuthorizer(policy).bind(binding("viewer")).check(readRequest),
		);
		const secondary = new Error("forbidden response failed");
		for (const [onForbidden, expected] of [
			[
				() => {
					throw secondary;
				},
				[original, secondary],
			],
			[
				async () => {
					throw secondary;
				},
				[original, secondary],
			],
			[
				() => {
					throw original;
				},
				[original],
			],
		] as const) {
			const reported: unknown[] = [];
			const middleware = createRolebookMiddleware({
				policy,
				getBinding: () => undefined,
				onForbidden,
				onInternalError: (error) => {
					reported.push(error);
				},
			});
			const app = new Hono();
			app.onError(middleware.onError);
			app.get("/", () => {
				throw original;
			});
			const response = await app.request("/");
			expect(response.status).toBe(500);
			expect(await response.text()).toBe("Internal Server Error");
			expect(reported[0]).toBe(original);
			expect(reported).toEqual([...expected]);
		}
	});

	test("reports response-construction failures without losing the original error", async () => {
		const original = new HTTPException(409, { message: "conflict" });
		const secondary = new Error("response construction failed");
		// `context.newResponse(response.body, response)` reads the status of the exception's response.
		const response = Object.defineProperty(new Response("conflict"), "status", {
			get() {
				throw secondary;
			},
		});
		original.getResponse = () => response;
		const reported: unknown[] = [];
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => undefined,
			onInternalError: (error) => {
				reported.push(error);
			},
		});
		const app = new Hono();
		app.onError(middleware.onError);
		app.get("/", () => {
			throw original;
		});
		const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const answered = await app.request("/");
			expect(answered.status).toBe(500);
			expect(await answered.text()).toBe("Internal Server Error");
			expect(reported).toHaveLength(2);
			expect(reported[0]).toBe(original);
			expect(reported[1]).toBe(secondary);
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});

	const nonErrors: Record<string, (context: Context) => unknown> = {
		"a string": () => "downstream failure",
		"a plain object": () => ({ code: "DOWNSTREAM" }),
		"an object with getResponse": () => ({
			getResponse: () => new Response("own", { status: 409 }),
		}),
		"a Response": (context) => context.json({ error: "conflict" }, 409),
	};
	for (const [label, create] of Object.entries(nonErrors)) {
		for (const position of ["a route handler", "middleware after next()"] as const) {
			test(`${label} thrown from ${position} never becomes its own response`, async () => {
				let thrown: unknown;
				const reported: unknown[] = [];
				const middleware = createRolebookMiddleware({
					policy,
					getBinding: () => binding("reader"),
					onInternalError: (error) => reported.push(error),
				});
				const app = new Hono();
				app.onError(middleware.onError);
				const fail = (context: Context): never => {
					thrown = create(context);
					throw thrown;
				};
				if (position === "a route handler")
					app.get("/", middleware.requirePermission(readRequest), fail);
				else
					app.get(
						"/",
						middleware.requirePermission(readRequest),
						async (context, next) => {
							await next();
							fail(context);
						},
						(context) => context.text("ok"),
					);

				const answer = app.request("/");
				expect(answer).toBeInstanceOf(Promise);
				const outcome = await Promise.resolve(answer).then(
					(response) => ({ response }),
					(escaped: unknown) => ({ escaped }),
				);
				if (honoMajor === 4) {
					// Hono 4 calls onError for Error instances only, so Rolebook never sees the value.
					if (!("escaped" in outcome)) throw new Error("expected app.request() to reject");
					expect(outcome.escaped).toBe(thrown);
					expect(reported).toEqual([]);
					return;
				}
				// Hono 5 wraps the value in an Error, which has no response of its own.
				if (!("response" in outcome)) throw outcome.escaped;
				expect(outcome.response.status).toBe(500);
				expect(await outcome.response.text()).toBe("Internal Server Error");
				expect(reported).toHaveLength(1);
				const [wrapper] = reported;
				if (!(wrapper instanceof Error)) throw new Error("expected an Error wrapper");
				expect(wrapper.cause).toBe(thrown);
				expect(wrapper.message).toBe(typeof thrown === "string" ? thrown : "");
			});
		}
	}

	test("maps AuthorizationError and HTTPException thrown after next()", async () => {
		const denial = new AuthorizationError(
			createAuthorizer(policy).bind(binding("viewer")).check(readRequest),
		);
		for (const [error, status, body] of [
			[denial, 403, JSON.stringify({ error: "Forbidden" })],
			[new HTTPException(409, { message: "conflict" }), 409, "conflict"],
		] as const) {
			const reported: unknown[] = [];
			const middleware = createRolebookMiddleware({
				policy,
				getBinding: () => binding("reader"),
				onInternalError: (failure) => reported.push(failure),
			});
			const app = new Hono();
			app.onError(middleware.onError);
			let handled = false;
			app.get(
				"/",
				middleware.requirePermission(readRequest),
				async (_context, next) => {
					await next();
					throw error;
				},
				(context) => {
					handled = true;
					return context.text("ok");
				},
			);
			const response = await app.request("/");
			expect(handled).toBe(true);
			expect(response.status).toBe(status);
			expect(await response.text()).toBe(body);
			expect(reported).toEqual([]);
		}
	});

	test("reads an error response method once with its original receiver", async () => {
		let reads = 0;
		const exception = new HTTPException(409, { message: "conflict" });
		const getResponse = exception.getResponse;
		Object.defineProperty(exception, "getResponse", {
			get() {
				reads += 1;
				if (reads > 1) throw new Error("response method read twice");
				return getResponse;
			},
		});
		const app = new Hono();
		app.onError(createRolebookMiddleware({ policy, getBinding: () => undefined }).onError);
		app.get("/", () => {
			throw exception;
		});
		const response = await app.request("/");
		expect(response.status).toBe(409);
		expect(await response.text()).toBe("conflict");
		expect(reads).toBe(1);
	});

	test("routes unexpected errors to a supplied reporter instead of the console", async () => {
		const reported: { error: unknown; hasContext: boolean }[] = [];
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("reader"),
			onInternalError: (error, context) => reported.push({ error, hasContext: !!context }),
		});
		const app = new Hono();
		const downstream = new Error("unrelated downstream failure");
		app.get("/boom", middleware.requirePermission(readRequest), () => {
			throw downstream;
		});
		app.onError(middleware.onError);

		const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const response = await app.request("/boom");
			expect(response.status).toBe(500);
			expect(await response.text()).toBe("Internal Server Error");
			expect(reported).toEqual([{ error: downstream, hasContext: true }]);
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});

	test("still answers 500 when the error reporter itself throws", async () => {
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("reader"),
			onInternalError: () => {
				throw new Error("the logger transport is down");
			},
		});
		const app = new Hono();
		app.get("/boom", middleware.requirePermission(readRequest), () => {
			throw new Error("unrelated downstream failure");
		});
		app.onError(middleware.onError);

		const response = await app.request("/boom");
		expect(response.status).toBe(500);
		expect(await response.text()).toBe("Internal Server Error");
	});

	test("still answers 500 when an async error reporter rejects", async () => {
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("reader"),
			onInternalError: async () => {
				throw new Error("the async logger transport is down");
			},
		});
		const app = new Hono();
		app.onError(middleware.onError);
		app.get("/", () => {
			throw new Error("downstream failure");
		});

		const response = await app.request("/");
		expect(response.status).toBe(500);
		expect(await response.text()).toBe("Internal Server Error");
		// Allow rejected promises to surface: an unhandled reporter rejection fails the test run.
		await new Promise<void>((resolve) => setImmediate(resolve));
	});

	test("binds afresh for every permission check by default", async () => {
		const tenants: (string | undefined)[] = [];
		const seen: unknown[] = [];
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: (context) => {
				tenants.push(context.req.param("tenant"));
				return binding("reader");
			},
		});
		const app = new Hono<RolebookEnv<typeof policy>>();
		const recordAuthorization = (context: Context) => {
			seen.push(context.get("authorization"));
			return readRequest;
		};
		app.use("/api/*", middleware.requirePermission(recordAuthorization));
		app.get(
			"/api/:tenant/documents",
			middleware.requirePermission(recordAuthorization),
			(context) => context.text("ok"),
		);

		expect((await app.request("/api/acme/documents")).status).toBe(200);
		// The route-level check sees the route parameter the app-level check could not.
		expect(tenants).toEqual([undefined, "acme"]);
		expect(seen).toHaveLength(2);
		expect(seen[1]).not.toBe(seen[0]);
	});

	test("loads the binding once per request when reuse is enabled", async () => {
		const tenants: (string | undefined)[] = [];
		const seen: unknown[] = [];
		const middleware = createRolebookMiddleware({
			policy,
			reuseBindingPerRequest: true,
			getBinding: async (context) => {
				tenants.push(context.req.param("tenant"));
				await Promise.resolve();
				return binding("reader");
			},
		});
		const app = new Hono<RolebookEnv<typeof policy>>();
		const recordAuthorization = (context: Context) => {
			seen.push(context.get("authorization"));
			return readRequest;
		};
		app.use("/api/*", middleware.requirePermission(recordAuthorization));
		app.get(
			"/api/:tenant/documents",
			middleware.requirePermission(recordAuthorization),
			(context) => {
				seen.push(context.get("authorization"));
				return context.text("ok");
			},
		);

		expect((await app.request("/api/acme/documents")).status).toBe(200);
		// One load, by the first check - which is why reuse must be opted into.
		expect(tenants).toEqual([undefined]);
		expect(seen).toHaveLength(3);
		expect(seen[0]).toBeDefined();
		expect(seen[1]).toBe(seen[0]);
		expect(seen[2]).toBe(seen[0]);

		// The next request loads its own binding rather than reusing the previous one.
		expect((await app.request("/api/acme/documents")).status).toBe(200);
		expect(tenants).toEqual([undefined, undefined]);
		expect(seen).toHaveLength(6);
		expect(seen[3]).not.toBe(seen[0]);
		expect(seen[4]).toBe(seen[3]);
	});

	test("reuses a request binding for a later denial and never remembers an absent one", async () => {
		const bindings = [undefined, binding("reader")];
		let bindingCalls = 0;
		const middleware = createRolebookMiddleware({
			policy,
			reuseBindingPerRequest: true,
			getBinding: () => bindings[bindingCalls++],
		});
		const app = new Hono();
		app.get(
			"/documents",
			middleware.requirePermission(readRequest),
			middleware.requirePermission({ permission: "document:update", resource }),
			(context) => context.text("ok"),
		);

		expect((await app.request("/documents")).status).toBe(401);
		expect(bindingCalls).toBe(1);
		// A reader passes the first check and is denied by the second, from the same single load.
		expect((await app.request("/documents")).status).toBe(403);
		expect(bindingCalls).toBe(2);
	});

	test("shares one pending binding load between overlapping checks on one request", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let bindingCalls = 0;
		const middleware = createRolebookMiddleware({
			policy,
			reuseBindingPerRequest: true,
			getBinding: async () => {
				bindingCalls++;
				await gate;
				return binding("reader");
			},
		});
		const seen: unknown[] = [];
		const app = new Hono<RolebookEnv<typeof policy>>();
		app.get("/documents", async (context) => {
			const record = async () => {
				seen.push(context.get("authorization"));
			};
			const checks = Promise.all([
				middleware.requirePermission(readRequest)(context, record),
				middleware.requirePermission(readRequest)(context, record),
			]);
			release();
			await checks;
			return context.text("ok");
		});

		expect((await app.request("/documents")).status).toBe(200);
		expect(bindingCalls).toBe(1);
		expect(seen).toHaveLength(2);
		expect(seen[1]).toBe(seen[0]);
	});

	test("loads again on the same request after a missing or failed binding", async () => {
		const outcomes: Array<() => ReturnType<typeof binding> | undefined> = [
			() => undefined,
			() => {
				throw new Error("directory unavailable");
			},
			() => binding("reader"),
		];
		let bindingCalls = 0;
		const middleware = createRolebookMiddleware({
			policy,
			reuseBindingPerRequest: true,
			getBinding: () => outcomes[bindingCalls++]?.(),
		});
		const statuses: number[] = [];
		const app = new Hono();
		app.get("/documents", async (context) => {
			const check = middleware.requirePermission(readRequest);
			let passed = false;
			const response = await check(context, async () => {
				passed = true;
			});
			statuses.push(response instanceof Response ? response.status : 0);
			await expect(check(context, async () => {})).rejects.toThrow("directory unavailable");
			await check(context, async () => {
				passed = true;
			});
			return context.text(passed ? "ok" : "denied");
		});

		const response = await app.request("/documents");
		expect(await response.text()).toBe("ok");
		expect(statuses).toEqual([401]);
		expect(bindingCalls).toBe(3);
	});

	for (const reuseBindingPerRequest of [false, true]) {
		test(`never takes an authorization from the Hono context (reuse ${reuseBindingPerRequest})`, async () => {
			const permissivePolicy = definePolicy({
				resources: { document: { actions: ["read", "update"] } },
				roles: {
					editor: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
				},
			});
			const planted = createAuthorizer(permissivePolicy).bind({
				subject,
				assignments: [
					{
						subject,
						role: "editor",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
				],
			});
			let bindingCalls = 0;
			const middleware = createRolebookMiddleware({
				policy,
				reuseBindingPerRequest,
				getBinding: () => {
					bindingCalls++;
					return binding("reader");
				},
			});
			const app = new Hono<RolebookEnv<typeof policy>>();
			const plant = async (context: Context<RolebookEnv<typeof policy>>, next: Next) => {
				context.set("authorization", planted);
				await next();
			};
			app.use("*", plant);
			app.get(
				"/documents",
				middleware.requirePermission(readRequest),
				plant,
				middleware.requirePermission({ permission: "document:update", resource }),
				(context) => context.text("ok"),
			);

			// The planted authorization would allow the update; the middleware's own binding does not.
			expect(planted.check({ permission: "document:update", resource }).allowed).toBe(true);
			expect((await app.request("/documents")).status).toBe(403);
			expect(bindingCalls).toBe(reuseBindingPerRequest ? 1 : 2);
		});
	}

	test("does not share a request's binding between middleware instances", async () => {
		const calls: string[] = [];
		const readers = createRolebookMiddleware({
			policy,
			reuseBindingPerRequest: true,
			getBinding: () => {
				calls.push("reader");
				return binding("reader");
			},
		});
		const viewers = createRolebookMiddleware({
			policy,
			reuseBindingPerRequest: true,
			getBinding: () => {
				calls.push("viewer");
				return binding("viewer");
			},
		});
		const app = new Hono();
		app.get(
			"/documents",
			readers.requirePermission(readRequest),
			viewers.requirePermission(readRequest),
			(context) => context.text("ok"),
		);

		expect((await app.request("/documents")).status).toBe(403);
		expect(calls).toEqual(["reader", "viewer"]);
	});

	test("passes an evaluation-fault reporter through without reporting ordinary denials", async () => {
		const reported: unknown[] = [];
		const middleware = createRolebookMiddleware({
			policy,
			getBinding: () => binding("viewer"),
			onEvaluationFault: (error) => reported.push(error),
		});
		const app = new Hono();
		app.get("/documents", middleware.requirePermission(readRequest), (context) =>
			context.text("ok"),
		);

		// A role without the permission is an ordinary denial, not an evaluator fault.
		expect((await app.request("/documents")).status).toBe(403);
		expect(reported).toEqual([]);
	});
});
