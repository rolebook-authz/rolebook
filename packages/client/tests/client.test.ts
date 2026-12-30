import { expect, test } from "bun:test";
import { createSharingHandler } from "@rolebook/server";
import {
	HierarchyUnavailableError as ServerHierarchyUnavailableError,
	PolicyUnavailableError as ServerPolicyUnavailableError,
} from "@rolebook/sharing";
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	AuditHistoryError,
	createIdempotencyKey,
	createSharingClient,
	DEFAULT_MAX_RESPONSE_BYTES,
	DEFAULT_TIMEOUT_MS,
	HierarchyUnavailableError,
	InvalidCursorError,
	type SharingHeadersInit,
	SharingHttpError,
} from "../src/index.js";
import { createFixture, editor, invitee, project, project2 } from "./fixture.js";

type Handler = (request: Request) => Promise<Response>;

function handlerFor(): { fixture: ReturnType<typeof createFixture>; handler: Handler } {
	const fixture = createFixture();
	const actors = new Map([
		["owner", fixture.context({ type: "user", id: "owner" })],
		["editor", fixture.context(editor)],
		["invitee", fixture.context(invitee)],
	]);
	const handler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: (request) => actors.get(request.headers.get("x-test-actor") ?? ""),
	});
	return { fixture, handler };
}

function clientOver(
	handler: Handler,
	options: {
		headers?: SharingHeadersInit | (() => SharingHeadersInit | Promise<SharingHeadersInit>);
		fetch?: (input: string, init: RequestInit) => Promise<Response>;
		credentials?: "omit" | "same-origin" | "include";
		baseUrl?: string;
	} = {},
) {
	return createSharingClient({
		baseUrl: options.baseUrl ?? "http://app.test/api/sharing/",
		fetch: options.fetch ?? ((input, init) => handler(new Request(input, init))),
		...(options.headers === undefined
			? { headers: { "x-test-actor": "owner" } }
			: { headers: options.headers }),
		...(options.credentials === undefined ? {} : { credentials: options.credentials }),
	});
}

test("every operation returns its typed result", async () => {
	const { handler } = handlerFor();
	const client = clientOver(handler);
	expect(await client.authorize({ resource: project, action: "read" })).toEqual({
		allowed: true,
		code: "ALLOWED",
	});
	const permissions = await client.permissions({ resource: project });
	expect(permissions.ok).toBe(true);
	if (permissions.ok) expect(permissions.permissions.decisions.read).toEqual({ allowed: true });
	const described = await client.describeAccess({ resource: project });
	expect(described.ok).toBe(true);
	if (described.ok) {
		expect(described.access.owner.createdAt).toBeInstanceOf(Date);
		expect(described.access.owner.createdAt.toISOString()).toBe("2025-01-01T00:00:00.000Z");
		expect(described.access.members[0]?.expiresAt).toBeInstanceOf(Date);
		expect(described.access.members[0]?.expiresAt?.toISOString()).toBe("2025-02-01T00:00:00.000Z");
	}
	const listed = await client.listAccessible({ type: "project", action: "read", limit: 1 });
	expect(listed.resources[0]?.resource.type).toBe("project");
	expect(listed.resources[0]?.resource.id).toBe("project_1");
	expect(typeof listed.nextCursor).toBe("string");
	const next = await client.listAccessible({
		type: "project",
		action: "read",
		limit: 1,
		...(listed.nextCursor === undefined ? {} : { cursor: listed.nextCursor }),
	});
	expect(next.exhausted).toBe(true);
	const history = await client.auditHistory({ resource: project, limit: 100 });
	expect(history.ok).toBe(true);
	if (history.ok) {
		expect(history.page.events[0]?.occurredAt).toBeInstanceOf(Date);
		expect(history.page.events[0]?.occurredAt.toISOString()).toBe("2025-01-01T00:00:00.000Z");
	}
	const executed = await client.execute({
		kind: "grantRole",
		resource: project2,
		subject: invitee,
		role: "viewer",
		expiresAt: new Date("2025-06-01T00:00:00.000Z"),
		idempotencyKey: "client-grant",
	});
	expect(executed).toMatchObject({ ok: true, code: "APPLIED" });
});

test("headers select the actor and a caller content type is replaced", async () => {
	const { handler } = handlerFor();
	for (const headers of [
		{ "x-test-actor": "editor" },
		new Headers({ "x-test-actor": "editor" }),
		async () => ({ "x-test-actor": "editor" }) satisfies SharingHeadersInit,
	]) {
		const client = clientOver(handler, { headers });
		const decision = await client.authorize({ resource: project, action: "manage_members" });
		expect(decision).toEqual({ allowed: false, code: "FORBIDDEN" });
	}
	const seen: { contentType: string | null } = { contentType: null };
	const capturing = clientOver(handler, {
		headers: { "Content-Type": "text/plain", "x-test-actor": "owner" },
		fetch: (input, init) => {
			seen.contentType = new Headers(init.headers).get("content-type");
			expect(input).toBe("http://app.test/api/sharing/v1/sharing.authorize");
			return handler(new Request(input, init));
		},
	});
	expect((await capturing.authorize({ resource: project, action: "read" })).allowed).toBe(true);
	expect(seen.contentType).toBe("application/json");
});

test("credentials default to same-origin and the platform fetch is used when omitted", async () => {
	const { handler } = handlerFor();
	let credentials: RequestCredentials | undefined;
	const client = clientOver(handler, {
		fetch: (input, init) => {
			credentials = init.credentials;
			return handler(new Request(input, init));
		},
	});
	await client.authorize({ resource: project, action: "read" });
	expect(credentials).toBe("same-origin");

	const original = globalThis.fetch;
	globalThis.fetch = ((input: string, init: RequestInit) =>
		handler(new Request(input, init))) as typeof fetch;
	try {
		const platform = createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			headers: { "x-test-actor": "owner" },
		});
		expect((await platform.authorize({ resource: project, action: "read" })).code).toBe("ALLOWED");
	} finally {
		globalThis.fetch = original;
	}
});

test("maps HTTP failures onto the client error classes", async () => {
	const { handler } = handlerFor();
	const client = clientOver(handler);
	await expect(
		client.listAccessible({ type: "project", action: "read", limit: 1, cursor: "nope" }),
	).rejects.toMatchObject({ name: "InvalidCursorError", code: "INVALID_CURSOR" });
	const cursor = await client
		.listAccessible({ type: "project", action: "read", limit: 1, cursor: "nope" })
		.catch((error: unknown) => error);
	expect(cursor).toBeInstanceOf(RangeError);
	expect(cursor).toBeInstanceOf(InvalidCursorError);

	const listing = await client
		.listAccessible({ type: "project", action: "read", limit: 0 })
		.catch((error: unknown) => error);
	expect(listing).toBeInstanceOf(AccessibleListingError);
	expect(listing).toBeInstanceOf(RangeError);
	expect((listing as AccessibleListingError).code).toBe("INVALID_LIMIT");

	const audit = await client
		.auditHistory({ resource: project, limit: 0 })
		.catch((error: unknown) => error);
	expect(audit).toBeInstanceOf(AuditHistoryError);
	expect(audit).toBeInstanceOf(RangeError);
	expect((audit as AuditHistoryError).name).toBe("AuditHistoryError");
	expect((audit as AuditHistoryError).code).toBe("INVALID_LIMIT");

	const anonymous = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: (input, init) => handler(new Request(input, init)),
	});
	const unauthenticated = await anonymous
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(unauthenticated).toBeInstanceOf(SharingHttpError);
	expect(unauthenticated).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });

	const forbidden = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		headers: { "x-test-actor": "owner" },
		fetch: (input, init) => {
			const headers = new Headers(init.headers);
			headers.set("origin", "https://evil.example");
			return handler(new Request(input, { ...init, headers }));
		},
	});
	const csrf = await forbidden
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(csrf).toMatchObject({ name: "SharingHttpError", status: 403, code: "CSRF" });

	const plain = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		headers: { "x-test-actor": "owner" },
		fetch: (input, init) => {
			const headers = new Headers(init.headers);
			headers.set("content-type", "text/plain");
			return handler(new Request(input, { ...init, headers }));
		},
	});
	const media = await plain
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(media).toMatchObject({ status: 415, code: "UNSUPPORTED_MEDIA_TYPE" });

	const html = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: () =>
			Promise.resolve(
				new Response("<html>", { status: 500, headers: { "content-type": "text/html" } }),
			),
	});
	const unexpected = await html
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(unexpected).toMatchObject({ code: "UNEXPECTED_RESPONSE", status: 500 });

	const missing = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: () =>
			Promise.resolve(
				new Response("{}", { status: 500, headers: { "content-type": "application/json" } }),
			),
	});
	const noError = await missing
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(noError).toBeInstanceOf(SharingHttpError);
	expect((noError as SharingHttpError).code).toBe("UNEXPECTED_RESPONSE");

	const badGateway = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: () => Promise.resolve(new Response("nope", { status: 502 })),
	});
	const gateway = await badGateway
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(gateway).toMatchObject({ status: 502, code: "UNEXPECTED_RESPONSE" });

	const detailed = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: () =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						error: {
							code: "INVALID_REQUEST",
							message: "Request body must be a JSON object",
							issues: [{ path: "", message: "must be a JSON object" }],
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
			),
	});
	const issues = await detailed
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(issues).toBeInstanceOf(SharingHttpError);
	expect((issues as SharingHttpError).issues).toEqual([
		{ path: "", message: "must be a JSON object" },
	]);

	const failure = new Error("network down");
	const rejecting = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: () => Promise.reject(failure),
	});
	const propagated = await rejecting
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(propagated).toBe(failure);
});

function answering(body: string, status = 200, contentType = "application/json") {
	return createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: () =>
			Promise.resolve(new Response(body, { status, headers: { "content-type": contentType } })),
	});
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		(value) => ({ resolved: value }),
		(error: unknown) => error,
	);
}

test("an HTTP 200 body that is not the operation's result is never returned", async () => {
	const check = { resource: project, action: "read" } as const;
	const cases: [string, (client: ReturnType<typeof answering>) => Promise<unknown>][] = [
		// A proxy or SSO page answering 200 with HTML.
		["<html><body>Sign in</body></html>", (client) => client.authorize(check)],
		["", (client) => client.authorize(check)],
		// Wrong types must not read as a decision: "false" is truthy.
		['{"allowed":"false","code":"NOT_FOUND_OR_DENIED"}', (client) => client.authorize(check)],
		['{"allowed":"true","code":"ALLOWED"}', (client) => client.authorize(check)],
		['{"allowed":true}', (client) => client.authorize(check)],
		['{"allowed":true,"code":"FORBIDDEN"}', (client) => client.authorize(check)],
		['{"allowed":true,"code":"ALLOWED","extra":1}', (client) => client.authorize(check)],
		['{"allowed":false,"allowed":true,"code":"ALLOWED"}', (client) => client.authorize(check)],
		["null", (client) => client.authorize(check)],
		// A describeAccess body of the wrong shape.
		['{"ok":true,"code":"DESCRIBED"}', (client) => client.describeAccess({ resource: project })],
		[
			'{"ok":true,"code":"DESCRIBED","access":{"members":"x"}}',
			(client) => client.describeAccess({ resource: project }),
		],
		[
			'{"ok":true,"code":"LISTED","page":{"resource":{"type":"project","id":"project_1"},"events":[{"occurredAt":"2025-02-30T00:00:00Z"}],"exhausted":true}}',
			(client) => client.auditHistory({ resource: project, limit: 1 }),
		],
		[
			'{"resources":"none","exhausted":true}',
			(client) => client.listAccessible({ type: "project", action: "read", limit: 1 }),
		],
		['{"ok":"true","code":"EVALUATED"}', (client) => client.permissions({ resource: project })],
		[
			'{"ok":true,"code":"APPLIED"}',
			(client) =>
				client.execute({
					kind: "revokeMember",
					resource: project,
					subject: editor,
					idempotencyKey: "k",
				}),
		],
	];
	for (const [body, run] of cases) {
		const outcome = await rejection(run(answering(body, 200, "text/html")));
		expect(outcome).toBeInstanceOf(SharingHttpError);
		expect(outcome).toMatchObject({ status: 200, code: "UNEXPECTED_RESPONSE" });
	}
	expect(await answering('{"allowed":false,"code":"FORBIDDEN"}').authorize(check)).toEqual({
		allowed: false,
		code: "FORBIDDEN",
	});
});

test("an error body that does not match the contract is UNEXPECTED_RESPONSE", async () => {
	const check = { resource: project, action: "read" } as const;
	for (const body of [
		'{"error":{"code":"INVALID_REQUEST","message":"x","issues":"not a list"}}',
		'{"error":{"code":"INVALID_REQUEST","message":"x","extra":true}}',
		'{"error":{"code":"INVALID_CURSOR"}}',
	]) {
		const outcome = await rejection(answering(body, 400).authorize(check));
		expect(outcome).toBeInstanceOf(SharingHttpError);
		expect(outcome).toMatchObject({ status: 400, code: "UNEXPECTED_RESPONSE" });
	}
});

test("a call that outlives timeoutMs rejects with TIMEOUT, never a decision", async () => {
	const check = { resource: project, action: "read" } as const;
	let signal: AbortSignal | null | undefined;
	const hanging = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		timeoutMs: 20,
		fetch: (_input, init) => {
			signal = init.signal;
			// Ignores the signal, so the deadline itself must settle the call.
			return new Promise<Response>(() => {});
		},
	});
	const outcome = await rejection(hanging.authorize(check));
	expect(outcome).toBeInstanceOf(SharingHttpError);
	expect(outcome).toMatchObject({ status: 0, code: "TIMEOUT", name: "SharingHttpError" });
	expect(signal?.aborted).toBe(true);
	expect(signal?.reason).toBe(outcome);

	// A server that sends headers and then stalls the body is bounded too.
	const stalled = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		timeoutMs: 20,
		fetch: (_input, init) =>
			Promise.resolve(
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode('{"allowed":'));
							init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
						},
					}),
					{ status: 200 },
				),
			),
	});
	expect(await rejection(stalled.authorize(check))).toMatchObject({ code: "TIMEOUT", status: 0 });

	// The platform fetch honours the signal.
	const original = globalThis.fetch;
	globalThis.fetch = ((_input: string, init: RequestInit) =>
		new Promise((_, reject) => {
			init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
		})) as typeof fetch;
	try {
		const platform = createSharingClient({ baseUrl: "http://app.test/api/sharing", timeoutMs: 10 });
		expect(await rejection(platform.authorize(check))).toMatchObject({ code: "TIMEOUT" });
	} finally {
		globalThis.fetch = original;
	}

	const { handler } = handlerFor();
	const quick = clientOver(handler);
	expect((await quick.authorize(check)).code).toBe("ALLOWED");
	expect(DEFAULT_TIMEOUT_MS).toBe(10_000);
	for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2_147_483_648, "10" as never]) {
		expect(() => createSharingClient({ baseUrl: "http://app.test", timeoutMs })).toThrow(
			"timeoutMs must be an integer from 1 to 2147483647",
		);
	}
});

test("an invalid Date matches the in-process membership expiry result", async () => {
	const { handler } = handlerFor();
	const client = clientOver(handler);
	const result = await client.execute({
		kind: "grantRole",
		resource: project2,
		subject: invitee,
		role: "viewer",
		expiresAt: new Date("nope"),
		idempotencyKey: "client-bad-date",
	});
	expect(result).toEqual({ ok: false, code: "MEMBERSHIP_EXPIRY_INVALID" });
});

test("rejects invalid client options and issues uuid keys", () => {
	expect(() => createSharingClient({ baseUrl: "" })).toThrow("baseUrl must be a non-empty string");
	expect(() => createSharingClient({ baseUrl: 1 as never })).toThrow(
		"baseUrl must be a non-empty string",
	);
	expect(() => createSharingClient({ baseUrl: "http://app.test", fetch: 1 as never })).toThrow(
		"fetch must be a function",
	);
	expect(createIdempotencyKey()).toMatch(
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
	);
});

test("redirects and oversized bodies are refused, never followed or returned", async () => {
	expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(4_194_304);
	const read = (client: ReturnType<typeof createSharingClient>) =>
		client.authorize({ resource: project, action: "read" }).catch((error: unknown) => error);
	const clientFor = (respond: () => Response, maxResponseBytes?: number) =>
		createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			fetch: () => Promise.resolve(respond()),
			...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
		});

	// The platform fetch is told to refuse redirects before it re-sends headers and body.
	let requestedRedirect: unknown;
	const { handler } = handlerFor();
	const real = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		headers: { "x-test-actor": "owner" },
		fetch: (input, init) => {
			requestedRedirect = init.redirect;
			return handler(new Request(input, init));
		},
	});
	expect(await real.authorize({ resource: project, action: "read" })).toMatchObject({
		allowed: true,
	});
	expect(requestedRedirect).toBe("error");

	// A custom fetch that hands back a redirect, or one it already followed, is rejected.
	const redirect = await read(
		clientFor(
			() => new Response(null, { status: 307, headers: { location: "https://other.test/" } }),
		),
	);
	expect(redirect).toBeInstanceOf(SharingHttpError);
	expect(redirect).toMatchObject({ code: "UNEXPECTED_RESPONSE", status: 307 });
	const followed = await read(
		clientFor(() =>
			Object.defineProperty(new Response('{"allowed":true}', { status: 200 }), "redirected", {
				value: true,
			}),
		),
	);
	expect(followed).toMatchObject({ code: "UNEXPECTED_RESPONSE", status: 200 });

	// A body over the limit is rejected from its declared length, or while it is being read.
	const declared = await read(
		clientFor(
			() => new Response("x".repeat(200), { status: 200, headers: { "content-length": "200" } }),
			100,
		),
	);
	expect(declared).toMatchObject({ code: "UNEXPECTED_RESPONSE", status: 200 });
	const streamed = await read(
		clientFor(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new Uint8Array(64));
							controller.enqueue(new Uint8Array(64));
							controller.close();
						},
					}),
					{ status: 200 },
				),
			100,
		),
	);
	expect(streamed).toMatchObject({ code: "UNEXPECTED_RESPONSE", status: 200 });

	// An empty body is not a result.
	const empty = await read(clientFor(() => new Response(null, { status: 200 })));
	expect(empty).toMatchObject({ code: "UNEXPECTED_RESPONSE", status: 200 });

	for (const maxResponseBytes of [0, 1.5, 67_108_865, Number.NaN]) {
		expect(() =>
			createSharingClient({ baseUrl: "http://app.test/api/sharing", maxResponseBytes }),
		).toThrow("maxResponseBytes must be an integer from 1 to 67108864");
	}
});

test("listAccessible maps a typed 503 ACCESS_LISTING_UNAVAILABLE end to end, through the real handler", async () => {
	const { fixture, handler } = handlerFor();
	// An adapter without the strict page capability: the server answers the typed refusal.
	(fixture.adapter as { runConsistentPage?: unknown }).runConsistentPage = undefined;
	const failure = await clientOver(handler)
		.listAccessible({ type: "project", action: "read", limit: 1 })
		.catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(AccessListingUnavailableError);
	expect(failure).toMatchObject({
		name: "AccessListingUnavailableError",
		code: "ACCESS_LISTING_UNAVAILABLE",
		reason: "capability_missing",
		message: "Access listing unavailable",
	});
});

test("C0-1: execute end to end through the real handler — a thrown adapter profile_mismatch is the typed HierarchyUnavailableError, never a domain result", async () => {
	const { fixture, handler } = handlerFor();
	fixture.adapter.applyMutation = (async () => {
		throw new ServerHierarchyUnavailableError("profile_mismatch");
	}) as typeof fixture.adapter.applyMutation;
	const failure = await clientOver(handler)
		.execute({
			kind: "grantRole",
			resource: project2,
			subject: invitee,
			role: "viewer",
			idempotencyKey: "client-c0-hue",
		})
		.catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(HierarchyUnavailableError);
	expect(failure).toMatchObject({
		name: "HierarchyUnavailableError",
		code: "HIERARCHY_UNAVAILABLE",
		reason: "profile_mismatch",
	});
});

test("R6: a 503 HIERARCHY_UNAVAILABLE is a typed error on any operation; malformed envelopes stay unexpected", async () => {
	const over = (body: string, status = 503) =>
		createSharingClient({
			baseUrl: "http://app.test/api/sharing/",
			fetch: async () =>
				new Response(body, { status, headers: { "content-type": "application/json" } }),
		});
	const valid = `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"Hierarchy unavailable","reason":"quarantined"}}`;
	for (const call of [
		(client: ReturnType<typeof over>) => client.authorize({ resource: project, action: "read" }),
		(client: ReturnType<typeof over>) =>
			client.listAccessible({ type: "project", action: "read", limit: 1 }),
	]) {
		const failure = await call(over(valid)).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(HierarchyUnavailableError);
		expect(failure).toMatchObject({
			name: "HierarchyUnavailableError",
			code: "HIERARCHY_UNAVAILABLE",
			reason: "quarantined",
		});
	}
	for (const body of [
		// Code without a reason, an unknown reason, a listing reason, and an extra key.
		`{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x"}}`,
		`{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"later"}}`,
		`{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"changed"}}`,
		`{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"corrupt","extra":1}}`,
	]) {
		const outcome = await over(body)
			.authorize({ resource: project, action: "read" })
			.catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(SharingHttpError);
		expect(outcome).toMatchObject({ status: 503, code: "UNEXPECTED_RESPONSE" });
	}
	// The valid envelope with another status is an ordinary HTTP error, not the typed refusal.
	const misplaced = await over(valid, 500)
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(misplaced).not.toBeInstanceOf(HierarchyUnavailableError);
	expect(misplaced).toMatchObject({ name: "SharingHttpError", status: 500 });
});

test("ROLEBOOK-101: a policy-store outage is SharingHttpError 503 POLICY_UNAVAILABLE end to end, through the real handler", async () => {
	const { fixture } = handlerFor();
	const wrapped = {
		...fixture.sharing,
		forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
			const tenant = fixture.sharing.forTenant(context);
			return {
				...tenant,
				authorize: async () => {
					throw new ServerPolicyUnavailableError("STORE_UNREACHABLE");
				},
			} as typeof tenant;
		},
	} as typeof fixture.sharing;
	const server = createSharingHandler({
		sharing: wrapped,
		basePath: "/api/sharing",
		getContext: () => fixture.context({ type: "user", id: "owner" }),
	});
	const failure = await clientOver(server)
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(SharingHttpError);
	expect(failure).toMatchObject({
		status: 503,
		code: "POLICY_UNAVAILABLE",
		message: "Policy unavailable",
	});
	// A reason on it is not the contract: the envelope is refused.
	const reasoned = await createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: async () =>
			new Response(
				`{"error":{"code":"POLICY_UNAVAILABLE","message":"x","reason":"STORE_UNREACHABLE"}}`,
				{ status: 503, headers: { "content-type": "application/json" } },
			),
	})
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(reasoned).toMatchObject({ status: 503, code: "UNEXPECTED_RESPONSE" });
});

test("a malformed ACCESS_LISTING_UNAVAILABLE envelope stays UNEXPECTED_RESPONSE", async () => {
	for (const body of [
		// Code without a reason, an unknown reason, and a reason on another code.
		`{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x"}}`,
		`{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x","reason":"later"}}`,
		`{"error":{"code":"INTERNAL","message":"x","reason":"changed"}}`,
		`{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x","reason":"changed","extra":1}}`,
	]) {
		const client = createSharingClient({
			baseUrl: "http://app.test/api/sharing/",
			fetch: async () =>
				new Response(body, { status: 503, headers: { "content-type": "application/json" } }),
		});
		const outcome = await client
			.listAccessible({ type: "project", action: "read", limit: 1 })
			.catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(SharingHttpError);
		expect(outcome).toMatchObject({ status: 503, code: "UNEXPECTED_RESPONSE" });
	}
	// The valid envelope with another status is not a listing refusal either: an ordinary HTTP error.
	const wrongStatus = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: async () =>
			new Response(
				`{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x","reason":"changed"}}`,
				{ status: 500, headers: { "content-type": "application/json" } },
			),
	});
	const misplaced = await wrongStatus
		.listAccessible({ type: "project", action: "read", limit: 1 })
		.catch((error: unknown) => error);
	expect(misplaced).not.toBeInstanceOf(AccessListingUnavailableError);
	expect(misplaced).toMatchObject({
		name: "SharingHttpError",
		status: 500,
		code: "ACCESS_LISTING_UNAVAILABLE",
	});
	// The valid envelope on another operation is not a listing refusal.
	const other = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: async () =>
			new Response(
				`{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x","reason":"changed"}}`,
				{ status: 503, headers: { "content-type": "application/json" } },
			),
	});
	const outcome = await other
		.authorize({ resource: project, action: "read" })
		.catch((error: unknown) => error);
	expect(outcome).toMatchObject({
		name: "SharingHttpError",
		status: 503,
		code: "ACCESS_LISTING_UNAVAILABLE",
	});
});

test("new description is a separate operation and an older server returns UNKNOWN_OPERATION", async () => {
	const { handler } = handlerFor();
	const client = clientOver(handler);
	const legacy = await client.describeAccess({ resource: project });
	const result = await client.describeInheritedAccess({ resource: project });
	expect(legacy.ok && result.ok && result.access.direct).toEqual(legacy.ok && legacy.access);
	expect(result.ok && result.access.inherited).toEqual([]);
	const old = clientOver(async (request) => {
		expect(new URL(request.url).pathname).toContain("sharing.describeInheritedAccess");
		return Response.json(
			{ error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" } },
			{ status: 404 },
		);
	});
	await expect(old.describeInheritedAccess({ resource: project })).rejects.toMatchObject({
		status: 404,
		code: "UNKNOWN_OPERATION",
	});
});

test("access details is a separate operation carrying direct and inherited rows", async () => {
	const { handler } = handlerFor();
	const client = clientOver(handler);
	const legacy = await client.describeAccess({ resource: project });
	const details = await client.describeAccessDetails({ resource: project });
	expect(details.ok && details.access.direct).toEqual(legacy.ok && legacy.access);
	expect(details.ok && details.access.inherited).toEqual([]);
	// Dates revive and the literal flag survives only on this operation's rows.
	const body = {
		ok: true,
		code: "DESCRIBED",
		access: {
			direct: {
				resource: project,
				sharingRevision: "7",
				owner: {
					subject: { type: "user", id: "owner" },
					createdAt: "2025-01-01T00:00:00.000Z",
					createdBy: { type: "user", id: "owner" },
				},
				members: [
					{
						subject: { type: "user", id: "editor" },
						role: "legacy",
						roleUnavailable: true,
						createdAt: "2025-01-01T00:00:00.000Z",
						createdBy: { type: "user", id: "owner" },
						expiresAt: "2025-02-01T00:00:00.000Z",
					},
				],
				invitations: [
					{
						id: "inv_1",
						recipient: { type: "email", email: "invitee@example.test" },
						role: "legacy",
						roleUnavailable: true,
						expiresAt: "2025-02-01T00:00:00.000Z",
						createdAt: "2025-01-01T00:00:00.000Z",
						createdBy: { type: "user", id: "owner" },
					},
				],
			},
			inherited: [
				{
					from: { type: "folder", id: "folder_1" },
					depth: 1,
					subject: { type: "user", id: "editor" },
					role: "viewer",
				},
			],
		},
	};
	const golden = clientOver(async (request) => {
		expect(new URL(request.url).pathname).toContain("sharing.describeAccessDetails");
		return Response.json(body);
	});
	const revived = await golden.describeAccessDetails({ resource: project });
	expect(revived.ok && revived.access.direct.members[0]).toMatchObject({
		roleUnavailable: true,
		createdAt: new Date("2025-01-01T00:00:00.000Z"),
		expiresAt: new Date("2025-02-01T00:00:00.000Z"),
	});
	expect(revived.ok && revived.access.direct.invitations?.[0]).toMatchObject({
		roleUnavailable: true,
	});
	expect(revived.ok && revived.access.inherited).toHaveLength(1);
	// A denial resolves as the closed NOT_FOUND_OR_DENIED result, never an exception.
	const denied = clientOver(async () => Response.json({ ok: false, code: "NOT_FOUND_OR_DENIED" }));
	await expect(denied.describeAccessDetails({ resource: project })).resolves.toEqual({
		ok: false,
		code: "NOT_FOUND_OR_DENIED",
	});
	// An older server's 404 is the typed UNKNOWN_OPERATION error.
	const old = clientOver(async () =>
		Response.json(
			{ error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" } },
			{ status: 404 },
		),
	);
	await expect(old.describeAccessDetails({ resource: project })).rejects.toMatchObject({
		status: 404,
		code: "UNKNOWN_OPERATION",
	});
	// The details payload is refused as a response to an older operation (closed schemas).
	const misplaced = clientOver(async () => Response.json(body));
	await expect(misplaced.describeAccess({ resource: project })).rejects.toMatchObject({
		code: "UNEXPECTED_RESPONSE",
	});
});

test("strict audit failure is a typed 503", async () => {
	const client = createSharingClient({
		baseUrl: "http://app.test/api/sharing/",
		fetch: async () =>
			Response.json(
				{ error: { code: "AUDIT_UNAVAILABLE", message: "Decision audit unavailable" } },
				{ status: 503 },
			),
	});
	await expect(client.authorize({ resource: project, action: "read" })).rejects.toMatchObject({
		name: "AuditUnavailableError",
		code: "AUDIT_UNAVAILABLE",
	});
});

test("delegated methods preserve each wire outcome and refuse malformed responses without fallback", async () => {
	const cases = await Bun.file(
		new URL("../../http/tests/fixtures/delegated-wire.json", import.meta.url),
	).json();
	for (const [name, entry] of Object.entries(cases) as [
		keyof ReturnType<typeof clientOver>["delegated"],
		{ request: never; responses: Record<string, unknown>[] },
	][]) {
		for (const [status, answer, expected] of [
			...entry.responses.map((r) => [200, r, "success"] as const),
			[200, { ...entry.responses[0], unexpected: true }, "UNEXPECTED_RESPONSE"],
			[
				404,
				{ error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" } },
				"UNKNOWN_OPERATION",
			],
			[
				404,
				{ error: { code: "UNKNOWN_OPERATION", message: "Unknown operation", extra: 1 } },
				"UNEXPECTED_RESPONSE",
			],
		] as const) {
			let calls = 0;
			const client = clientOver(async (req) => {
				calls++;
				expect(new URL(req.url).pathname.endsWith(`/sharing.delegated.${name}`)).toBe(true);
				expect(await req.json()).toEqual(entry.request);
				return Response.json(answer, { status });
			});
			const result = client.delegated[name](entry.request);
			if (expected === "success") expect<unknown>(await result).toEqual(answer);
			else await expect(result).rejects.toMatchObject({ code: expected });
			expect(calls).toBe(1);
		}
	}
});

test("a command changed while headers resolve is sent as it was submitted", async () => {
	const sent: { url: string; body: unknown }[] = [];
	const answer = (input: string, init: RequestInit) => {
		sent.push({ url: input, body: init.body });
		return Promise.resolve(new Response("{}", { status: 500 }));
	};
	const command = () => ({
		kind: "revokeMember" as const,
		resource: { type: "project" as const, id: "project_1" },
		subject: { type: "user", id: "user_1" },
		expectedSharingRevision: "revision-3",
		idempotencyKey: "intent-1",
	});
	const { expectedSharingRevision, ...unconditional } = command();
	const expected = {
		url: "http://app.test/api/sharing/v1/sharing.executeIfUnchanged",
		body: JSON.stringify({ command: unconditional, expectedSharingRevision }),
	};
	const change = (input: ReturnType<typeof command>) => {
		input.resource.id = "project_2";
		input.subject.id = "user_2";
		input.expectedSharingRevision = "revision-4";
		input.idempotencyKey = "intent-2";
	};

	const inside = command();
	await rejection(
		createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			fetch: answer,
			headers: async () => {
				await Promise.resolve();
				change(inside);
				return {};
			},
		}).execute(inside),
	);

	// Even headers returned synchronously leave a gap before the request is sent.
	const after = command();
	const pending = rejection(
		createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			fetch: answer,
			headers: () => ({}),
		}).execute(after),
	);
	change(after);
	await pending;

	expect(sent).toEqual([expected, expected]);
});

test("an input that cannot be encoded rejects before headers or fetch run", async () => {
	let headerCalls = 0;
	let fetchCalls = 0;
	const client = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		headers: async () => {
			headerCalls += 1;
			return {};
		},
		fetch: () => {
			fetchCalls += 1;
			return Promise.resolve(new Response("{}"));
		},
	});
	const outcome = await rejection(
		client.authorize({ resource: project, action: "read", extra: 1n } as never),
	);
	expect(outcome).toBeInstanceOf(TypeError);
	expect({ headerCalls, fetchCalls }).toEqual({ headerCalls: 0, fetchCalls: 0 });
});

test("an input that serializes to nothing rejects before headers or fetch run", async () => {
	let headerCalls = 0;
	let fetchCalls = 0;
	const client = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		headers: () => {
			headerCalls += 1;
			return {};
		},
		fetch: () => {
			fetchCalls += 1;
			return Promise.resolve(new Response("{}"));
		},
	});
	const outcome = await rejection(
		client.authorize({ resource: project, action: "read", toJSON: () => undefined } as never),
	);
	expect(outcome).toBeInstanceOf(TypeError);
	expect({ headerCalls, fetchCalls }).toEqual({ headerCalls: 0, fetchCalls: 0 });
});

/** Lets the abandoned exchange run everything it still has queued. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

const cancels: [string, () => void | Promise<void>][] = [
	["resolves", () => {}],
	["rejects", () => Promise.reject(new Error("cancel failed"))],
	["never settles", () => new Promise<void>(() => {})],
];

/** A body that sends part of an answer, then stalls. It records how it is read and cancelled. */
function stalledBody(cancel: () => void | Promise<void>) {
	const log = { pulls: 0, reasons: [] as unknown[] };
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				log.pulls += 1;
				if (log.pulls === 1) controller.enqueue(new TextEncoder().encode('{"allowed":true,'));
				else return new Promise<void>(() => {});
			},
			cancel(reason) {
				log.reasons.push(reason);
				return cancel();
			},
		},
		{ highWaterMark: 0 },
	);
	return { log, response: new Response(stream, { status: 200 }) };
}

for (const [name, cancel] of cancels) {
	test(`a stalled body is cancelled at the deadline when fetch ignores the signal and cancel ${name}`, async () => {
		const { log, response } = stalledBody(cancel);
		const client = createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			timeoutMs: 20,
			fetch: () => Promise.resolve(response),
		});
		const outcome = await rejection(client.authorize({ resource: project, action: "read" }));
		expect(outcome).toBeInstanceOf(SharingHttpError);
		expect(outcome).toMatchObject({ status: 0, code: "TIMEOUT" });
		await settle();
		expect(log.reasons).toEqual([outcome]);
		expect(log.pulls).toBe(2);
		expect(response.body?.locked).toBe(false);
	});

	test(`a response that arrives after the deadline is discarded unread when cancel ${name}`, async () => {
		const { log, response } = stalledBody(cancel);
		let respond: (response: Response) => void = () => {};
		const client = createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			timeoutMs: 20,
			fetch: () =>
				new Promise<Response>((resolve) => {
					respond = resolve;
				}),
		});
		const outcome = await rejection(client.authorize({ resource: project, action: "read" }));
		expect(outcome).toMatchObject({ status: 0, code: "TIMEOUT" });
		respond(response);
		await settle();
		expect(log.reasons).toEqual([outcome]);
		expect(log.pulls).toBe(0);
		expect(response.body?.locked).toBe(false);
	});
}

const rejectedResponses: [string, ResponseInit, number][] = [
	["a declared oversized body", { status: 200, headers: { "content-length": "9" } }, 0],
	["a streamed oversized body", { status: 200 }, 1],
	["a redirect", { status: 302, headers: { location: "/elsewhere" } }, 0],
];

for (const [name, cancel] of cancels) {
	for (const [kind, init, pulls] of rejectedResponses) {
		test(`${kind} is refused without waiting when cancel ${name}`, async () => {
			const { log, response: source } = stalledBody(cancel);
			const response = new Response(source.body, init);
			const client = createSharingClient({
				baseUrl: "http://app.test/api/sharing",
				// Waiting for a cancel that never settles would end in TIMEOUT instead.
				timeoutMs: 1_000,
				maxResponseBytes: 8,
				fetch: () => Promise.resolve(response),
			});
			const outcome = await rejection(client.authorize({ resource: project, action: "read" }));
			expect(outcome).toBeInstanceOf(SharingHttpError);
			expect(outcome).toMatchObject({ status: init.status, code: "UNEXPECTED_RESPONSE" });
			expect(log.reasons).toHaveLength(1);
			expect(log.pulls).toBe(pulls);
			expect(response.body?.locked).toBe(false);
		});
	}
}

test("a completed read releases the body and stops listening for the deadline", async () => {
	const { handler } = handlerFor();
	let response: Response | undefined;
	let added = 0;
	let removed = 0;
	const client = clientOver(handler, {
		fetch: async (input, init) => {
			const answer = await handler(new Request(input, { ...init, signal: null }));
			const signal = init.signal as AbortSignal;
			const add = signal.addEventListener.bind(signal);
			const remove = signal.removeEventListener.bind(signal);
			signal.addEventListener = ((...args: Parameters<typeof add>) => {
				added += 1;
				add(...args);
			}) as typeof signal.addEventListener;
			signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
				removed += 1;
				remove(...args);
			}) as typeof signal.removeEventListener;
			response = answer;
			return answer;
		},
	});
	expect((await client.authorize({ resource: project, action: "read" })).code).toBe("ALLOWED");
	expect({ added, removed }).toEqual({ added: 1, removed: 1 });
	expect(response?.body?.locked).toBe(false);
});

test("late synchronous fetch results are refused before the timer can fire", async () => {
	let signal: AbortSignal | undefined | null;
	const client = createSharingClient({
		baseUrl: "/sharing",
		timeoutMs: 2,
		fetch: (_url, init) => {
			signal = init.signal;
			const end = performance.now() + 8;
			while (performance.now() < end) {
				/* simulate synchronous transport work */
			}
			return Promise.resolve(Response.json({ allowed: true, code: "ALLOWED" }));
		},
	});
	const outcome = await rejection(client.authorize({ resource: project, action: "read" }));
	expect(outcome).toMatchObject({ status: 0, code: "TIMEOUT" });
	expect(signal?.reason).toBe(outcome);
});

test("strict UTF-8 reads reject bad bytes and incomplete final characters but allow chunk splits", async () => {
	const enc = new TextEncoder();
	const list = (...chunks: Uint8Array[]) =>
		createSharingClient({
			baseUrl: "/sharing",
			fetch: () =>
				Promise.resolve(
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								for (const chunk of chunks) controller.enqueue(chunk);
								controller.close();
							},
						}),
					),
				),
		}).listAccessible({ type: "project", action: "read", limit: 1 });
	const start = enc.encode('{"resources":[{"resource":{"type":"project","id":"a');
	const end = enc.encode('b"}}],"exhausted":true}');
	for (const bytes of [
		[start, Uint8Array.of(255), end],
		[start, Uint8Array.of(195)],
	]) {
		expect(await rejection(list(...bytes))).toMatchObject({
			status: 200,
			code: "UNEXPECTED_RESPONSE",
		});
	}
	expect(
		(await list(start, Uint8Array.of(195), Uint8Array.of(169), end)).resources[0]?.resource.id,
	).toBe("aéb");
});

test("both execute operations require invitations only for a newly applied issue", async () => {
	const applied = { ok: true, code: "APPLIED", sharingRevision: "2" } as const;
	const replay = { ...applied, code: "ALREADY_APPLIED" } as const;
	const invitation = { id: "inv_1", token: "example" };
	for (const guard of [{}, { expectedSharingRevision: "1" }]) {
		const common = { resource: project, role: "viewer", idempotencyKey: "issue", ...guard };
		const issue = {
			...common,
			kind: "issueInvitation",
			recipient: { type: "subject", subject: invitee },
			expiresAt: new Date("2031-01-01T00:00:00Z"),
		} as const;
		const grant = { ...common, kind: "grantRole", subject: invitee } as const;
		const withToken = { ...applied, invitation };
		expect(await answering(JSON.stringify(withToken)).execute(issue)).toEqual(withToken);
		expect(await answering(JSON.stringify(replay)).execute(issue)).toEqual(replay);
		for (const [response, command] of [
			[applied, issue],
			[withToken, grant],
			[{ ...replay, invitation }, issue],
		] as const) {
			const call = answering(JSON.stringify(response)).execute(command);
			expect(await rejection(call)).toMatchObject({ code: "UNEXPECTED_RESPONSE", status: 200 });
		}
	}
});
