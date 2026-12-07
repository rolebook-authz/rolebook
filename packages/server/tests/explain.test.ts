import { expect, spyOn, test } from "bun:test";
import { isValidResult, matchesSchema } from "@rolebook/http";
import type { InspectionAuditEvent, ResourceSharing, TenantContext } from "@rolebook/sharing";
import { createSharingHandler, type SharingHandlerOptions } from "../src/index.js";
import {
	createFixture,
	editor,
	type FixtureOptions,
	outsider,
	owner,
	project,
	project2,
	viewer,
} from "./fixture.js";
import { handlerFor, operationUrl } from "./harness.js";

type Handler = (request: Request) => Promise<Response>;

const WIRE = (await Bun.file(
	new URL("../../http/tests/fixtures/explain-wire.json", import.meta.url),
).json()) as {
	readonly fixedBodies: Readonly<
		Record<
			"INVALID_REQUEST" | "NOT_FOUND_OR_DENIED" | "RATE_LIMITED" | "INSPECTION_UNAVAILABLE",
			{ readonly status: number; readonly text: string }
		>
	>;
	readonly explained: Readonly<Record<string, unknown>>;
};

const SECRET = "secret-sentinel-7f3a";
const READ = { resource: project, action: "read", subject: viewer };

/** The status, every header, and the exact body text of a response. */
async function snapshot(response: Response): Promise<{
	status: number;
	headers: [string, string][];
	text: string;
}> {
	return {
		status: response.status,
		headers: [...response.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
		text: await response.text(),
	};
}

/** What every response of sharing.explain carries, whatever its status. */
function expectInspectionHeaders(response: Response): void {
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
	expect(response.headers.get("x-content-type-options")).toBe("nosniff");
}

async function expectFixed(response: Response, code: keyof typeof WIRE.fixedBodies): Promise<void> {
	const { status, text } = WIRE.fixedBodies[code];
	expect(response.status).toBe(status);
	expectInspectionHeaders(response);
	expect(await response.text()).toBe(text);
}

function inspectionHooks(
	options: {
		readonly limited?: boolean;
		readonly auditFails?: boolean;
	} = {},
) {
	const calls = { acquire: 0, release: 0, events: [] as InspectionAuditEvent[] };
	const inspection = {
		limiter: {
			async acquire() {
				calls.acquire += 1;
				if (options.limited) return { allowed: false as const };
				return {
					allowed: true as const,
					release: () => {
						calls.release += 1;
					},
				};
			},
		},
		audit: {
			async append(event: InspectionAuditEvent) {
				if (options.auditFails) throw new Error(SECRET);
				calls.events.push(event);
			},
		},
	};
	return { calls, inspection };
}

function enabledFixture(options: Parameters<typeof inspectionHooks>[0] = {}) {
	const hooks = inspectionHooks(options);
	const fixtureOptions: FixtureOptions = { inspection: hooks.inspection };
	const fixture = createFixture(fixtureOptions);
	return { fixture, calls: hooks.calls, handler: handlerFor(fixture) };
}

function request(
	actor: string,
	body: BodyInit | null,
	headers: Record<string, string> = {},
	init: RequestInit = {},
): Request {
	return new Request(operationUrl("sharing.explain"), {
		method: "POST",
		headers: { "content-type": "application/json", "x-test-actor": actor, ...headers },
		body,
		...init,
	});
}

function explainRequest(actor: string, body: unknown, headers: Record<string, string> = {}) {
	return request(actor, typeof body === "string" ? body : JSON.stringify(body), headers);
}

/** A body stream that records whether anything ever pulled from it. */
function watchedBody(text = JSON.stringify(READ)): {
	body: ReadableStream<Uint8Array>;
	pulled: () => boolean;
} {
	let pulled = false;
	// A high-water mark of 0: the stream pulls only when a reader asks for data.
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				pulled = true;
				controller.enqueue(new TextEncoder().encode(text));
				controller.close();
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, pulled: () => pulled };
}

interface StubCalls {
	forTenant: TenantContext[];
	explain: unknown[];
	reads: number;
}

/** A structural root whose `explain` answers whatever `answer` returns or throws. */
function stubRoot(
	enabled: unknown,
	answer: (input: unknown) => unknown,
): { root: ResourceSharing<never>; calls: StubCalls; setEnabled: (value: unknown) => void } {
	const calls: StubCalls = { forTenant: [], explain: [], reads: 0 };
	let current = enabled;
	const root = {
		get inspectionEnabled() {
			calls.reads += 1;
			return current;
		},
		forTenant(context: TenantContext) {
			calls.forTenant.push(context);
			return {
				explain: async (input: unknown) => {
					calls.explain.push(input);
					return answer(input);
				},
			};
		},
	};
	return {
		root: root as unknown as ResourceSharing<never>,
		calls,
		setEnabled: (value) => {
			current = value;
		},
	};
}

function stubHandler(
	root: ResourceSharing<never>,
	options: Partial<SharingHandlerOptions> = {},
): { handler: Handler; reported: unknown[] } {
	const reported: unknown[] = [];
	const handler = createSharingHandler({
		sharing: root as never,
		basePath: "/api/sharing",
		getContext: (incoming) =>
			incoming.headers.get("x-test-actor") === "owner"
				? { tenantId: "tenant_a", actor: owner }
				: undefined,
		onInternalError: (error) => {
			reported.push(error);
		},
		...options,
	});
	return { handler, reported };
}

test("an authorized inspector receives exactly the library result", async () => {
	const { fixture, calls } = enabledFixture();
	const seen: unknown[] = [];
	// Wrap the real root to capture what the library returned for this very request.
	const root = {
		inspectionEnabled: fixture.sharing.inspectionEnabled,
		forTenant(context: TenantContext) {
			const tenant = fixture.sharing.forTenant(context);
			return {
				explain: async (input: Parameters<typeof tenant.explain>[0]) => {
					const result = await tenant.explain(input);
					seen.push(result);
					return result;
				},
			};
		},
	};
	expect(fixture.sharing.inspectionEnabled).toBe(true);
	const handler = handlerFor({ ...fixture, sharing: root as never });
	const response = await handler(explainRequest("owner", READ));
	expect(response.status).toBe(200);
	expectInspectionHeaders(response);
	const text = await response.text();
	const body = JSON.parse(text) as Record<string, unknown>;
	expect(isValidResult("sharing.explain", body)).toBe(true);
	expect(text).toBe(JSON.stringify(seen[0]));
	expect(Object.keys(body)).toEqual(["ok", "code", "explanation"]);
	expect(body).toMatchObject({
		ok: true,
		code: "EXPLAINED",
		explanation: {
			resource: project,
			target: viewer,
			action: "read",
			decision: { allowed: true, code: "ALLOWED" },
		},
	});
	expect(calls.acquire).toBe(1);
	expect(calls.events).toHaveLength(1);
	expect(calls.events[0]).toMatchObject({ outcome: "explained", actor: owner, target: viewer });
	// The inspector's own decision, with a field and no subject, is answered too.
	const self = await handler(
		explainRequest("owner", { resource: project, action: "manage_members", field: "title" }),
	);
	expect(self.status).toBe(200);
	expect(await self.json()).toMatchObject({
		explanation: { target: owner, field: "title", decision: { allowed: true, code: "ALLOWED" } },
	});
});

test("the body is forwarded exactly, and tenant and actor come only from getContext", async () => {
	const { root, calls } = stubRoot(true, () => ({ ok: false, code: "NOT_FOUND_OR_DENIED" }));
	const { handler } = stubHandler(root);
	const body = { resource: project, action: "read", subject: viewer, field: "metadata.title" };
	await expectFixed(await handler(explainRequest("owner", body)), "NOT_FOUND_OR_DENIED");
	expect(calls.forTenant).toEqual([{ tenantId: "tenant_a", actor: owner }]);
	expect(calls.explain).toEqual([body]);
	expect(Object.keys(calls.explain[0] as object)).toEqual(Object.keys(body));
	expect(Object.isFrozen(calls.explain[0])).toBe(true);
	await handler(explainRequest("owner", { action: "read", resource: project }));
	expect(calls.explain[1]).toEqual({ resource: project, action: "read" });
	expect(Object.keys(calls.explain[1] as object)).toEqual(["resource", "action"]);
});

test("unknown keys and non-object bodies are the fixed 400, never forwarded", async () => {
	const { root, calls } = stubRoot(true, () => {
		throw new Error("explain must not be called");
	});
	const { handler, reported } = stubHandler(root);
	for (const extra of [
		{ tenantId: "tenant_b" },
		{ actor: outsider },
		{ context: { tenantId: "tenant_b" } },
		{ assignments: [] },
		{ extra: 1 },
	]) {
		await expectFixed(
			await handler(explainRequest("owner", { ...READ, ...extra })),
			"INVALID_REQUEST",
		);
	}
	for (const text of [
		'{"__proto__":{},"resource":{"type":"project","id":"project_1"},"action":"read"}',
		"[]",
		'"text"',
		"null",
		"1",
		"true",
	]) {
		await expectFixed(await handler(explainRequest("owner", text)), "INVALID_REQUEST");
	}
	expect(calls.explain).toEqual([]);
	expect(calls.forTenant).toEqual([]);
	expect(reported).toEqual([]);
});

test("the library's INVALID_REQUEST is the fixed 400", async () => {
	const { handler, calls } = enabledFixture();
	for (const body of [
		{ resource: project },
		{ resource: { type: "folder", id: "f" }, action: "read" },
		{ resource: project, action: "delete" },
		{ resource: project, action: "read", field: "a.*" },
		{ resource: project, action: "read", subject: { type: "user" } },
		{},
	]) {
		await expectFixed(await handler(explainRequest("owner", body)), "INVALID_REQUEST");
	}
	expect(calls.acquire).toBe(0);
});

test("disabled is the private 404 before the body is read, with no hook called", async () => {
	for (const enabled of [undefined, false, "true", 1, {}, null]) {
		const { root, calls } = stubRoot(enabled, () => {
			throw new Error("explain must not be called");
		});
		const { handler, reported } = stubHandler(root);
		const watched = watchedBody();
		const incoming = request("owner", watched.body, {}, { duplex: "half" } as RequestInit);
		await expectFixed(await handler(incoming), "NOT_FOUND_OR_DENIED");
		expect(watched.pulled()).toBe(false);
		expect(incoming.bodyUsed).toBe(false);
		// Over the limit, malformed, or full of unknown keys: still the same 404, still unread.
		const big = request("owner", "x".repeat(20_000), { "content-length": "20000" });
		await expectFixed(await handler(big), "NOT_FOUND_OR_DENIED");
		expect(big.bodyUsed).toBe(false);
		await expectFixed(await handler(explainRequest("owner", "{")), "NOT_FOUND_OR_DENIED");
		await expectFixed(
			await handler(explainRequest("owner", { ...READ, tenantId: "x" })),
			"NOT_FOUND_OR_DENIED",
		);
		expect(calls.forTenant).toEqual([]);
		expect(calls.explain).toEqual([]);
		expect(reported).toEqual([]);
	}
	// The same watched body is read once inspection is enabled, so the probe above is meaningful.
	const enabledRoot = stubRoot(true, () => ({ ok: false, code: "RATE_LIMITED" }));
	const watched = watchedBody();
	const read = request("owner", watched.body, {}, { duplex: "half" } as RequestInit);
	await expectFixed(await stubHandler(enabledRoot.root).handler(read), "RATE_LIMITED");
	expect(watched.pulled()).toBe(true);
	expect(enabledRoot.calls.explain).toEqual([READ]);
	// A real instance without an inspection configuration: no limiter, no audit, no explain.
	const fixture = createFixture();
	expect(fixture.sharing.inspectionEnabled).toBe(false);
	const handler = handlerFor(fixture);
	await expectFixed(await handler(explainRequest("owner", READ)), "NOT_FOUND_OR_DENIED");
});

test("the capability is read once, when the handler is created", async () => {
	const throwing = {
		get inspectionEnabled(): boolean {
			throw new Error(SECRET);
		},
		forTenant() {
			throw new Error("must not be called");
		},
	};
	const { handler: throwingHandler } = stubHandler(throwing as never);
	await expectFixed(await throwingHandler(explainRequest("owner", READ)), "NOT_FOUND_OR_DENIED");

	const off = stubRoot(false, () => ({ ok: false, code: "RATE_LIMITED" }));
	const { handler: offHandler } = stubHandler(off.root);
	expect(off.calls.reads).toBe(1);
	off.setEnabled(true);
	await expectFixed(await offHandler(explainRequest("owner", READ)), "NOT_FOUND_OR_DENIED");
	await expectFixed(await offHandler(explainRequest("owner", READ)), "NOT_FOUND_OR_DENIED");
	expect(off.calls.reads).toBe(1);
	expect(off.calls.explain).toEqual([]);

	let enabled = true;
	const on = {
		get inspectionEnabled() {
			return enabled;
		},
		forTenant: () => ({ explain: async () => ({ ok: false, code: "RATE_LIMITED" }) }),
	};
	const { handler: onHandler } = stubHandler(on as never);
	enabled = false;
	await expectFixed(await onHandler(explainRequest("owner", READ)), "RATE_LIMITED");
});

test("admission, method, CORS, CSRF, content type and authentication come first, unchanged", async () => {
	for (const enabled of [true, false]) {
		const { root, calls } = stubRoot(enabled, () => {
			throw new Error("explain must not be called");
		});
		const { handler } = stubHandler(root, { cors: { origins: ["https://ui.example"] } });
		const unauthenticated = watchedBody();
		const anonymous = request("nobody", unauthenticated.body, {}, {
			duplex: "half",
		} as RequestInit);
		const denied = await handler(anonymous);
		expect(denied.status).toBe(401);
		expectInspectionHeaders(denied);
		expect(await denied.json()).toEqual({
			error: { code: "UNAUTHENTICATED", message: "No authenticated tenant context" },
		});
		expect(unauthenticated.pulled()).toBe(false);
		const get = await handler(
			new Request(operationUrl("sharing.explain"), {
				method: "GET",
				headers: { "x-test-actor": "owner" },
			}),
		);
		expect(get.status).toBe(405);
		expect(get.headers.get("allow")).toBe("POST, OPTIONS");
		expectInspectionHeaders(get);
		expect(await get.json()).toEqual({
			error: { code: "METHOD_NOT_ALLOWED", message: "Use POST" },
		});
		const crossSite = await handler(
			explainRequest("owner", READ, { origin: "https://evil.example" }),
		);
		expect(crossSite.status).toBe(403);
		expectInspectionHeaders(crossSite);
		const plain = await handler(explainRequest("owner", READ, { "content-type": "text/plain" }));
		expect(plain.status).toBe(415);
		expectInspectionHeaders(plain);
		const preflight = await handler(
			new Request(operationUrl("sharing.explain"), {
				method: "OPTIONS",
				headers: { origin: "https://ui.example", "access-control-request-method": "POST" },
			}),
		);
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("cache-control")).toBe("no-store");
		expect(calls.explain).toEqual([]);
	}
});

test("disabled, private denial, and target unavailable are byte-identical", async () => {
	const { handler, calls } = enabledFixture();
	const disabled = handlerFor(createFixture());
	const origin = { origin: "http://app.test" };
	const responses = [
		await disabled(explainRequest("owner", READ, origin)),
		// The inspector is not allowed the inspection permission.
		await handler(explainRequest("editor", READ, origin)),
		// The inspector is not an eligible member of the tenant.
		await handler(explainRequest("outsider", READ, origin)),
		// The resource does not exist.
		await handler(
			explainRequest("owner", { ...READ, resource: { type: "project", id: "missing" } }, origin),
		),
		// The inspector is authorized, but the target is not an eligible member.
		await handler(explainRequest("owner", { ...READ, subject: outsider }, origin)),
		await handler(
			explainRequest("owner", { ...READ, subject: { type: "user", id: "nobody" } }, origin),
		),
	];
	const snapshots = await Promise.all(responses.map((response) => snapshot(response)));
	for (const entry of snapshots) expect(entry).toEqual(snapshots[0] as (typeof snapshots)[0]);
	expect(snapshots[0]?.status).toBe(404);
	expect(snapshots[0]?.text).toBe(WIRE.fixedBodies.NOT_FOUND_OR_DENIED.text);
	expect(calls.events.map((event) => event.outcome)).toEqual([
		"target_unavailable",
		"target_unavailable",
	]);
	// The library's own disabled and target codes collapse into the same bytes.
	for (const code of ["INSPECTION_DISABLED", "TARGET_UNAVAILABLE", "NOT_FOUND_OR_DENIED"]) {
		const { root } = stubRoot(true, () => ({ ok: false, code }));
		const { handler: stub } = stubHandler(root);
		const response = await stub(explainRequest("owner", READ, origin));
		expect(await snapshot(response)).toEqual(snapshots[0] as (typeof snapshots)[0]);
	}
});

test("the body limit is 8 KiB, decided while reading and before parsing", async () => {
	const { root, calls } = stubRoot(true, () => ({ ok: false, code: "RATE_LIMITED" }));
	const { handler } = stubHandler(root);
	const json = JSON.stringify(READ);
	const exact = json + " ".repeat(8192 - new TextEncoder().encode(json).byteLength);
	expect(new TextEncoder().encode(exact).byteLength).toBe(8192);
	await expectFixed(await handler(explainRequest("owner", exact)), "RATE_LIMITED");
	expect(calls.explain).toHaveLength(1);
	const over = `${exact} `;
	const tooLarge = {
		error: { code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds 8192 bytes" },
	};
	const byLength = await handler(explainRequest("owner", over));
	expect(byLength.status).toBe(413);
	expectInspectionHeaders(byLength);
	expect(await byLength.json()).toEqual(tooLarge);
	// A stream with no declared length is cut off as soon as it passes the limit; the rest of
	// the stream, which is not even JSON, is never read.
	let chunks = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			chunks += 1;
			controller.enqueue(new Uint8Array(4096).fill(0x7b));
			if (chunks === 100) controller.close();
		},
	});
	const byStream = await handler(request("owner", stream, {}, { duplex: "half" } as RequestInit));
	expect(byStream.status).toBe(413);
	expect(await byStream.json()).toEqual(tooLarge);
	expect(chunks).toBeLessThan(5);
	expect(calls.explain).toHaveLength(1);
	// A smaller configured limit still applies.
	const { handler: small } = stubHandler(root, { maxBodyBytes: 100 });
	const smaller = await small(explainRequest("owner", { ...READ, field: "x".repeat(100) }));
	expect(smaller.status).toBe(413);
	expect(await smaller.json()).toEqual({
		error: { code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds 100 bytes" },
	});
	// The other operations keep their own limit.
	const fixture = createFixture();
	const authorize = await handlerFor(fixture)(
		new Request(operationUrl("sharing.authorize"), {
			method: "POST",
			headers: { "content-type": "application/json", "x-test-actor": "owner" },
			body: JSON.stringify({ resource: project, action: "read" }) + " ".repeat(20_000),
		}),
	);
	expect(authorize.status).toBe(200);
});

test("malformed bodies get the ordinary transport errors", async () => {
	const { root, calls } = stubRoot(true, () => ({ ok: false, code: "RATE_LIMITED" }));
	const { handler } = stubHandler(root);
	for (const text of ["", "{", '{"resource":'] as const) {
		const response = await handler(explainRequest("owner", text));
		expect(response.status).toBe(400);
		expectInspectionHeaders(response);
		expect(await response.json()).toEqual({
			error: { code: "INVALID_REQUEST", message: "Request body is not valid JSON" },
		});
	}
	const bytes = await handler(request("owner", Uint8Array.from([0xff, 0xfe])));
	expect(bytes.status).toBe(400);
	expectInspectionHeaders(bytes);
	expect(await bytes.json()).toEqual({
		error: { code: "INVALID_REQUEST", message: "Request body is not valid UTF-8" },
	});
	expect(calls.explain).toEqual([]);
});

test("rate limiting and audit failure are the fixed 429 and 503", async () => {
	const limited = enabledFixture({ limited: true });
	await expectFixed(await limited.handler(explainRequest("owner", READ)), "RATE_LIMITED");
	expect(limited.calls.acquire).toBe(1);
	expect(limited.calls.events).toEqual([]);
	const failing = enabledFixture({ auditFails: true });
	const response = await failing.handler(explainRequest("owner", READ));
	await expectFixed(response, "INSPECTION_UNAVAILABLE");
});

test("a throw, a rejection, or an undocumented result is the fixed 503, and nothing is logged", async () => {
	const error = spyOn(console, "error").mockImplementation(() => {});
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		const accessor = Object.defineProperty({ ok: false }, "code", {
			enumerable: true,
			get: () => "RATE_LIMITED",
		});
		const answers: (() => unknown)[] = [
			() => {
				throw new Error(SECRET);
			},
			() => Promise.reject(new Error(SECRET)),
			() => {
				throw SECRET;
			},
			() => undefined,
			() => null,
			() => SECRET,
			() => [],
			() => ({}),
			() => ({ ok: false }),
			() => ({ ok: false, code: SECRET }),
			() => ({ ok: false, code: "EXPLAINED" }),
			() => ({ ok: "false", code: "RATE_LIMITED" }),
			() => ({ ok: false, code: "RATE_LIMITED", cause: SECRET }),
			() => ({ ok: false, code: "RATE_LIMITED", message: SECRET }),
			() => ({ ok: true, code: "EXPLAINED" }),
			() => ({ ok: true, code: "EXPLAINED", explanation: { secret: SECRET } }),
			() => ({ ...(WIRE.explained.allowed as object), detail: SECRET }),
			() => ({ ...(WIRE.explained.allowed as object), ok: false }),
			() => accessor,
			() =>
				new Proxy(
					{},
					{
						ownKeys: () => {
							throw new Error(SECRET);
						},
					},
				),
		];
		for (const answer of answers) {
			const { root } = stubRoot(true, answer);
			const { handler, reported } = stubHandler(root);
			const response = await handler(explainRequest("owner", READ));
			const text = await response.text();
			expect(response.status).toBe(503);
			expectInspectionHeaders(response);
			expect(text).toBe(WIRE.fixedBodies.INSPECTION_UNAVAILABLE.text);
			expect(text).not.toContain(SECRET);
			expect(reported).toEqual([]);
		}
		// A root that cannot produce a tenant handle, or a handle without explain.
		for (const forTenant of [
			() => {
				throw new Error(SECRET);
			},
			() => ({}),
		]) {
			const { handler, reported } = stubHandler({ inspectionEnabled: true, forTenant } as never);
			await expectFixed(await handler(explainRequest("owner", READ)), "INSPECTION_UNAVAILABLE");
			expect(reported).toEqual([]);
		}
		// A body stream that fails while it is read.
		const { root } = stubRoot(true, () => ({ ok: false, code: "RATE_LIMITED" }));
		const { handler, reported } = stubHandler(root);
		const broken = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(new Error(SECRET));
			},
		});
		const response = await handler(request("owner", broken, {}, { duplex: "half" } as RequestInit));
		await expectFixed(response, "INSPECTION_UNAVAILABLE");
		expect(reported).toEqual([]);
		// getContext failing keeps the transport's 500, but the request is not reported.
		const failingContext = stubHandler(root, {
			getContext: () => {
				throw new Error(SECRET);
			},
		});
		const internal = await failingContext.handler(explainRequest("owner", READ));
		expect(internal.status).toBe(500);
		expectInspectionHeaders(internal);
		expect(await internal.json()).toEqual({
			error: { code: "INTERNAL", message: "Internal error" },
		});
		expect(failingContext.reported).toEqual([]);
		const defaultReporter = createSharingHandler({
			sharing: root as never,
			basePath: "/api/sharing",
			getContext: () => {
				throw new Error(SECRET);
			},
		});
		expect((await defaultReporter(explainRequest("owner", READ))).status).toBe(500);
		expect(error).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	} finally {
		error.mockRestore();
		warn.mockRestore();
		log.mockRestore();
	}
});

test("each documented library failure maps to its fixed response", async () => {
	const expected = [
		["INVALID_REQUEST", "INVALID_REQUEST"],
		["INSPECTION_DISABLED", "NOT_FOUND_OR_DENIED"],
		["NOT_FOUND_OR_DENIED", "NOT_FOUND_OR_DENIED"],
		["TARGET_UNAVAILABLE", "NOT_FOUND_OR_DENIED"],
		["RATE_LIMITED", "RATE_LIMITED"],
		["INSPECTION_UNAVAILABLE", "INSPECTION_UNAVAILABLE"],
	] as const;
	for (const [library, wire] of expected) {
		const { root } = stubRoot(true, () => Object.freeze({ ok: false, code: library }));
		const { handler } = stubHandler(root);
		const response = await handler(explainRequest("owner", READ));
		await expectFixed(response, wire);
	}
	for (const [name, sample] of Object.entries(WIRE.explained)) {
		const { root } = stubRoot(true, () => sample);
		const { handler } = stubHandler(root);
		const response = await handler(explainRequest("owner", READ));
		expect({ name, status: response.status }).toEqual({ name, status: 200 });
		expectInspectionHeaders(response);
		expect(await response.text()).toBe(JSON.stringify(sample));
	}
	for (const [code, { text }] of Object.entries(WIRE.fixedBodies)) {
		expect(matchesSchema("Error", JSON.parse(text))).toBe(code === "INVALID_REQUEST");
	}
});

/** Every ordinary operation once, in a fixed order, from a fresh fixture. */
async function ordinaryResponses(options: FixtureOptions): Promise<unknown[]> {
	const fixture = createFixture(options);
	const handler = handlerFor(fixture);
	const send = async (actor: string, operation: string, body: unknown) => {
		const response = await handler(
			new Request(operationUrl(operation), {
				method: "POST",
				headers: { "content-type": "application/json", "x-test-actor": actor },
				body: typeof body === "string" ? body : JSON.stringify(body),
			}),
		);
		const text = await response.text();
		// Listing cursors are sealed under a random per-instance key; compare their presence.
		const sealed = text.replace(/"nextCursor":"[^"]+"/g, '"nextCursor":"<sealed>"');
		return {
			status: response.status,
			headers: [...response.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
			text: sealed,
		};
	};
	return [
		await send("owner", "sharing.authorize", { resource: project, action: "read" }),
		await send("editor", "sharing.authorize", { resource: project, action: "manage_members" }),
		await send("outsider", "sharing.authorize", { resource: project, action: "read" }),
		await send("owner", "sharing.permissions", { resource: project }),
		await send("outsider", "sharing.permissions", { resource: project }),
		await send("owner", "sharing.describeAccess", { resource: project }),
		await send("editor", "sharing.describeAccess", { resource: project }),
		await send("owner", "sharing.listAccessible", { type: "project", action: "read", limit: 1 }),
		await send("owner", "sharing.listAccessible", { type: "folder", action: "read", limit: 1 }),
		await send("owner", "sharing.auditHistory", { resource: project, limit: 10 }),
		await send("owner", "sharing.auditHistory", { resource: project, limit: 0 }),
		await send("owner", "sharing.execute", {
			command: {
				kind: "issueInvitation",
				resource: project2,
				recipient: { type: "subject", subject: editor },
				role: "viewer",
				expiresAt: "2025-02-01T00:00:00.000Z",
				idempotencyKey: "same",
			},
		}),
		await send("viewer", "sharing.execute", {
			command: {
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "editor",
				idempotencyKey: "self",
			},
		}),
		await send("nobody", "sharing.authorize", { resource: project, action: "read" }),
		await send("owner", "sharing.authorize", "{"),
		await send("owner", "sharing.nope", {}),
	];
}

test("ordinary operations answer byte for byte the same with inspection enabled or disabled", async () => {
	const disabled = await ordinaryResponses({});
	const enabled = await ordinaryResponses({ inspection: inspectionHooks().inspection });
	expect(enabled).toEqual(disabled);
	expect(disabled).toHaveLength(16);
	expect(JSON.stringify(disabled)).toContain("<sealed>");
});
