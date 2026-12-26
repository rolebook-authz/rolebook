import { describe, expect, test } from "bun:test";
import type { InspectionAuditEvent, ResourceSharing } from "@rolebook/sharing";
import { createSharingHandler, createTenantAdminHandler } from "../src/index.js";
import { createFixture, owner, project, TENANT, viewer } from "./fixture.js";
import { operationUrl } from "./harness.js";

const ORIGIN = "https://admin.example.test";
const SENTINEL = "cancel-sentinel-51c2";
const READ = { resource: project, action: "read" };
const EXPLAIN = { ...READ, subject: viewer };

const SURFACES = [
	{
		name: "sharing",
		admin: false,
		url: operationUrl("sharing.authorize"),
		limit: 65_536,
		input: READ,
		inspects: false,
	},
	{
		name: "admin",
		admin: true,
		url: `${ORIGIN}/admin/v1/access.forPerson`,
		limit: 65_536,
		input: { subject: viewer, type: "project", limit: 10 },
		inspects: false,
	},
	{
		name: "sharing inspection",
		admin: false,
		url: operationUrl("sharing.explain"),
		limit: 8192,
		input: EXPLAIN,
		inspects: true,
	},
	{
		name: "admin inspection",
		admin: true,
		url: `${ORIGIN}/admin/v1/access.explain`,
		limit: 8192,
		input: EXPLAIN,
		inspects: true,
	},
] as const;
type Surface = (typeof SURFACES)[number];

const CANCELS = {
	resolves: () => Promise.resolve(),
	rejects: () => Promise.reject(new Error(SENTINEL)),
	"never settles": () => new Promise<void>(() => {}),
} as const;

/** Both handlers over one root that counts `forTenant` calls, the only way to an operation. */
function setup(surface: Surface, inspectionEnabled = true) {
	const fixture = createFixture({
		inspection: {
			limiter: { acquire: async () => ({ allowed: true as const, release: () => {} }) },
			audit: { append: async (_event: InspectionAuditEvent) => {} },
		},
	});
	const seen = { dispatched: 0, reported: 0 };
	const sharing = {
		inspectionEnabled,
		forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
			seen.dispatched += 1;
			return fixture.sharing.forTenant(context);
		},
	} as unknown as ResourceSharing<never>;
	const onInternalError = () => {
		seen.reported += 1;
	};
	const handle = surface.admin
		? createTenantAdminHandler({
				sharing,
				basePath: "/admin",
				allowedOrigins: [ORIGIN],
				authorizeAdministration: () => ({ tenantId: TENANT, actor: owner }),
				onInternalError,
			})
		: createSharingHandler({
				sharing,
				basePath: "/api/sharing",
				getContext: () => fixture.context(owner),
				onInternalError,
			});
	return { handle, seen };
}

/** A request without `Content-Length` whose first chunk is valid JSON padded to `size` bytes. */
function streamed(surface: Surface, size: number, cancel: () => Promise<void>) {
	const calls = { pulls: 0, cancels: 0 };
	const json = new TextEncoder().encode(JSON.stringify(surface.input));
	const chunk = new Uint8Array(size).fill(0x20);
	chunk.set(json);
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				calls.pulls += 1;
				if (calls.pulls === 1) controller.enqueue(chunk);
				else controller.close();
			},
			cancel() {
				calls.cancels += 1;
				return cancel();
			},
		},
		// The stream pulls only when a reader asks for data.
		{ highWaterMark: 0 },
	);
	const request = new Request(surface.url, {
		method: "POST",
		headers: { "content-type": "application/json", origin: new URL(surface.url).origin },
		body,
		duplex: "half",
	} as RequestInit);
	expect(request.headers.has("content-length")).toBe(false);
	return { request, body, calls };
}

/** The response, or a failure if it waits on something that never settles. */
async function promptly(response: Promise<Response>): Promise<Response> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("the response was not prompt")), 1000);
	});
	try {
		return await Promise.race([response, late]);
	} finally {
		clearTimeout(timer);
	}
}

for (const surface of SURFACES)
	describe(`streamed body limit: ${surface.name}`, () => {
		for (const [label, cancel] of Object.entries(CANCELS))
			test(`one byte over is a prompt 413 when cancel ${label}`, async () => {
				const { handle, seen } = setup(surface);
				const { request, body, calls } = streamed(surface, surface.limit + 1, cancel);
				const response = await promptly(handle(request));
				expect(response.status).toBe(413);
				expect(response.headers.get("cache-control")).toBe("no-store");
				expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
				expect(response.headers.get("x-content-type-options")).toBe("nosniff");
				const text = await response.text();
				expect(text).not.toContain(SENTINEL);
				expect(JSON.parse(text)).toEqual({
					error: {
						code: "PAYLOAD_TOO_LARGE",
						message: `Request body exceeds ${surface.limit} bytes`,
					},
				});
				// A turn of the event loop, so an unobserved rejection would fail this test.
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(calls).toEqual({ pulls: 1, cancels: 1 });
				expect(body.locked).toBe(false);
				expect(seen).toEqual({ dispatched: 0, reported: 0 });
			});

		test("a body of exactly the limit is read whole and dispatched", async () => {
			const { handle, seen } = setup(surface);
			const { request, calls } = streamed(surface, surface.limit, CANCELS.resolves);
			const response = await promptly(handle(request));
			expect(response.status).toBe(200);
			expect(calls).toEqual({ pulls: 2, cancels: 0 });
			expect(seen).toEqual({ dispatched: 1, reported: 0 });
		});

		if (surface.inspects)
			test("disabled inspection answers its private 404 without touching the body", async () => {
				const { handle, seen } = setup(surface, false);
				const { request, calls } = streamed(surface, surface.limit + 1, CANCELS["never settles"]);
				const response = await promptly(handle(request));
				expect(response.status).toBe(404);
				expect(calls).toEqual({ pulls: 0, cancels: 0 });
				expect(request.bodyUsed).toBe(false);
				expect(seen).toEqual({ dispatched: 0, reported: 0 });
			});
	});
