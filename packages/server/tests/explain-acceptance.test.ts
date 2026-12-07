/**
 * Black-box acceptance tests for the HTTP operation `sharing.explain` (ROLEBOOK-7), written from
 * the frozen specification alone. They drive the public handler with real `Request` objects, over a
 * real sharing root (memory adapter) with and without an inspection configuration, and over
 * structural sharing-root doubles where a library outcome cannot be produced for real.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type InspectionAuditEvent,
	type InspectionAuditSink,
	type InspectionLimiter,
	type ResourceSharing,
	type SharingResourceConfigurations,
	type TenantContext,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { createSharingHandler, type SharingHandlerOptions } from "../src/index.js";

// ---------------------------------------------------------------------------------------------
// The contract's fixed bodies.
// ---------------------------------------------------------------------------------------------

const INVALID = Object.freeze({ error: { code: "INVALID_REQUEST", message: "Invalid request" } });
const PRIVATE = Object.freeze({
	error: { code: "NOT_FOUND_OR_DENIED", message: "Not found or denied" },
});
const LIMITED = Object.freeze({ error: { code: "RATE_LIMITED", message: "Rate limited" } });
const UNAVAILABLE = Object.freeze({
	error: { code: "INSPECTION_UNAVAILABLE", message: "Inspection unavailable" },
});

const CAP = 8_192;
const OPERATION = "sharing.explain";
const ORIGIN = "http://app.test";
const MOUNT = "/api/sharing";
const EXPLAIN_URL = `${ORIGIN}${MOUNT}/v1/${OPERATION}`;
const urlOf = (operation: string) => `${ORIGIN}${MOUNT}/v1/${operation}`;

// ---------------------------------------------------------------------------------------------
// A real sharing root over the memory adapter, with secret sentinels planted in policy conditions,
// a field pattern, subject attributes, principal attributes, and resource attributes.
// ---------------------------------------------------------------------------------------------

const TENANT = "tenant-explain";
const OTHER_TENANT = "tenant-other";
const START = new Date("2025-01-01T00:00:00.000Z");

const SECRET = Object.freeze({
	condition: "SENTINEL-COND-LITERAL-a41f",
	department: "SENTINEL-DEPT-ATTR-77b0",
	resourceNote: "SENTINEL-RESOURCE-NOTE-2c9e",
	email: "sentinel-principal@secret-7e1d.example",
	fieldPattern: "SENTINELFIELDPATTERNX3",
	stage: "SENTINEL-STAGE-ATTR-0d5c",
});

const owner = Object.freeze({ type: "user", id: "owner" });
const editor = Object.freeze({ type: "user", id: "editor" });
const viewer = Object.freeze({ type: "user", id: "viewer" });
const stranger = Object.freeze({ type: "user", id: "stranger" });
const ghost = Object.freeze({ type: "user", id: "ghost" });
const project = Object.freeze({ type: "project", id: "project-1" });
const missing = Object.freeze({ type: "project", id: "project-missing" });
const foreign = Object.freeze({ type: "project", id: "project-foreign" });

const ELIGIBLE = new Set(["owner", "editor", "viewer", "stranger"]);

const policy = definePolicy({
	resources: {
		project: {
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{
					effect: "allow",
					permission: "project:update",
					fields: ["title", `${SECRET.fieldPattern}.**`],
				},
				{
					effect: "deny",
					permission: "project:update",
					where: { fact: "resource.stage", operator: "equals", value: SECRET.condition },
				},
			],
		},
		project_viewer: {
			scope: "project",
			rules: [
				{
					effect: "allow",
					permission: "project:read",
					where: {
						all: [
							{ fact: "subject.department", operator: "equals", value: SECRET.department },
							{ not: { fact: "resource.archived", operator: "equals", value: true } },
						],
					},
				},
			],
		},
	},
});

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input): Promise<TenantPrincipal> {
		return {
			eligible: input.tenantId === TENANT && ELIGIBLE.has(input.subject.id),
			subject: {
				type: input.subject.type,
				id: input.subject.id,
				attributes: { department: SECRET.department },
			},
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
			attributes: { email: SECRET.email },
		} as TenantPrincipal;
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

interface LabOptions {
	/** false: no inspection configuration at all. */
	readonly inspection?: boolean;
	readonly limiter?: InspectionLimiter["acquire"];
	readonly append?: InspectionAuditSink["append"];
}

function lab(options: LabOptions = {}) {
	const clock = { now: () => new Date(START) };
	const adapter = createMemorySharingAdapter({ clock });
	adapter.seed({
		tenantId: TENANT,
		resourceId: project.id,
		resource: trustedResource(project, [], {
			stage: SECRET.stage,
			archived: false,
			note: SECRET.resourceNote,
		}),
		owner,
		createdAt: START,
		memberships: [
			{ subject: editor, role: "editor" },
			{ subject: viewer, role: "viewer" },
		],
	});
	adapter.seed({
		tenantId: OTHER_TENANT,
		resourceId: foreign.id,
		resource: trustedResource(foreign, [], { note: SECRET.resourceNote }),
		owner,
		createdAt: START,
	});
	const audits: InspectionAuditEvent[] = [];
	const limits: unknown[] = [];
	const releases = { count: 0 };
	const audit: InspectionAuditSink = {
		append:
			options.append ??
			(async (event) => {
				audits.push(event);
			}),
	};
	const limiter: InspectionLimiter = {
		acquire: async (input) => {
			limits.push(input);
			if (options.limiter) return options.limiter(input);
			return {
				allowed: true,
				release: () => {
					releases.count += 1;
				},
			};
		},
	};
	let sequence = 0;
	const definition = defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { editor: "project_editor", viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: { read: "project:read", update: "project:update" },
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:transfer_ownership",
				},
				adapter,
			},
		},
	});
	const sharing = createSharing<SharingResourceConfigurations>({
		definition,
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock,
		ids: {
			next: () => {
				sequence += 1;
				return `id_${sequence}`;
			},
		},
		...(options.inspection === false ? {} : { inspection: { audit, limiter } }),
	});
	return { sharing, audits, limits, releases };
}

/** Wraps a root so every `explain` result the library returns is recorded. */
function recording(root: ResourceSharing<SharingResourceConfigurations>) {
	const results: unknown[] = [];
	const contexts: TenantContext[] = [];
	const wrapped = {
		inspectionEnabled: root.inspectionEnabled,
		forTenant(context: TenantContext) {
			contexts.push(context);
			const tenant = root.forTenant(context);
			return {
				authorize: (input: never) => tenant.authorize(input),
				permissions: (input: never) => tenant.permissions(input),
				describeAccess: (input: never) => tenant.describeAccess(input),
				listAccessible: (input: never) => tenant.listAccessible(input),
				auditHistory: (input: never) => tenant.auditHistory(input),
				execute: (input: never) => tenant.execute(input),
				explain: async (input: never) => {
					const result = await tenant.explain(input);
					results.push(result);
					return result;
				},
			};
		},
	};
	return { root: wrapped, results, contexts };
}

const CONTEXTS = new Map<string, TenantContext>([
	["owner", { tenantId: TENANT, actor: owner }],
	["editor", { tenantId: TENANT, actor: editor }],
	["viewer", { tenantId: TENANT, actor: viewer }],
	["stranger", { tenantId: TENANT, actor: stranger }],
]);

function mount(
	sharing: unknown,
	options: Partial<SharingHandlerOptions<SharingResourceConfigurations>> = {},
): (request: Request) => Promise<Response> {
	return createSharingHandler({
		sharing: sharing as ResourceSharing<SharingResourceConfigurations>,
		basePath: MOUNT,
		getContext: (request) => CONTEXTS.get(request.headers.get("x-test-actor") ?? ""),
		onInternalError: () => {},
		...options,
	});
}

// ---------------------------------------------------------------------------------------------
// Sharing-root doubles.
// ---------------------------------------------------------------------------------------------

type ExplainBehaviour = (input: unknown) => unknown;

function double(behaviour: ExplainBehaviour, flag: { readonly value?: unknown } = { value: true }) {
	const calls = { explain: [] as unknown[], forTenant: [] as unknown[] };
	const root: Record<string, unknown> = {
		forTenant(context: unknown) {
			calls.forTenant.push(context);
			return {
				explain(input: unknown) {
					calls.explain.push(input);
					return behaviour(input);
				},
			};
		},
	};
	if ("value" in flag) root.inspectionEnabled = flag.value;
	return { root, calls };
}

// ---------------------------------------------------------------------------------------------
// Request and response helpers.
// ---------------------------------------------------------------------------------------------

interface SendOptions {
	readonly actor?: string | null;
	readonly method?: string;
	readonly url?: string;
	readonly headers?: Record<string, string>;
}

function request(body: BodyInit | null | undefined, options: SendOptions = {}): Request {
	const headers = new Headers({ "content-type": "application/json" });
	if (options.actor !== null) headers.set("x-test-actor", options.actor ?? "owner");
	for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
	const init: RequestInit & { duplex?: string } = {
		method: options.method ?? "POST",
		headers,
	};
	if (body !== undefined && body !== null) init.body = body;
	if (body instanceof ReadableStream) init.duplex = "half";
	return new Request(options.url ?? EXPLAIN_URL, init);
}

function json(value: unknown): string {
	return JSON.stringify(value);
}

/** A request body stream that records every pull and every byte it hands out. */
function trackedStream(source: { readonly bytes: number } | "endless", chunk = 1_024) {
	const stats = { pulls: 0, delivered: 0 };
	let remaining = source === "endless" ? Number.POSITIVE_INFINITY : source.bytes;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				stats.pulls += 1;
				if (remaining <= 0) {
					controller.close();
					return;
				}
				const size = Math.min(chunk, remaining);
				remaining -= size;
				stats.delivered += size;
				// "x" bytes: never valid JSON.
				controller.enqueue(new Uint8Array(size).fill(0x78));
			},
		},
		{ highWaterMark: 0 },
	);
	return { stream, stats };
}

/** A valid JSON text padded with trailing spaces to exactly `size` UTF-8 bytes. */
function padded(value: unknown, size: number): string {
	const text = JSON.stringify(value);
	const length = new TextEncoder().encode(text).byteLength;
	if (length > size) throw new Error("payload larger than the requested size");
	const result = text + " ".repeat(size - length);
	expect(new TextEncoder().encode(result).byteLength).toBe(size);
	return result;
}

function isJsonContentType(value: string | null): boolean {
	return value !== null && /^application\/json\s*(;|$)/i.test(value);
}

/** Every key path in a JSON value, sorted, so an extra or missing key anywhere fails. */
function keyPaths(value: unknown, prefix = "", into: string[] = []): string[] {
	if (value !== null && typeof value === "object") {
		if (Array.isArray(value)) {
			value.forEach((item, index) => {
				keyPaths(item, `${prefix}[${index}]`, into);
			});
		} else {
			for (const [key, item] of Object.entries(value)) {
				const path = prefix === "" ? key : `${prefix}.${key}`;
				into.push(path);
				keyPaths(item, path, into);
			}
		}
	}
	return into.sort();
}

function headerList(response: Response): string[] {
	return [...response.headers.entries()]
		.map(([name, value]) => `${name.toLowerCase()}: ${value}`)
		.sort();
}

interface Snapshot {
	readonly status: number;
	readonly text: string;
	readonly headers: readonly string[];
}

async function snapshot(response: Response): Promise<Snapshot> {
	return { status: response.status, headers: headerList(response), text: await response.text() };
}

/** Asserts the inspection response contract and returns the body text. */
async function expectFixed(response: Response, status: number, body: unknown): Promise<string> {
	expect(response.status).toBe(status);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(isJsonContentType(response.headers.get("content-type"))).toBe(true);
	const text = await response.text();
	const parsed = JSON.parse(text) as unknown;
	expect(parsed).toEqual(body);
	expect(keyPaths(parsed)).toEqual(keyPaths(body));
	return text;
}

function containsAny(text: string, needles: readonly string[]): string[] {
	return needles.filter((needle) => text.includes(needle));
}

const SECRET_VALUES = Object.values(SECRET);

// =============================================================================================
// Routing.
// =============================================================================================

describe("routing", () => {
	test("POST /v1/sharing.explain under the configured mount reaches the operation", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		const response = await handler(request(json({ resource: project, action: "read" })));
		expect(response.status).toBe(200);
		const body = (await response.json()) as { ok: unknown; code: unknown };
		expect(body.ok).toBe(true);
		expect(body.code).toBe("EXPLAINED");
		expect(enabled.audits).toHaveLength(1);
	});

	test("the root mount and a nested mount route exactly like the other operations", async () => {
		for (const basePath of ["", "/a/b-c"]) {
			const enabled = lab();
			const handler = mount(enabled.sharing, { basePath });
			const url = `${ORIGIN}${basePath}/v1/${OPERATION}`;
			const response = await handler(request(json({ resource: project, action: "read" }), { url }));
			expect(response.status).toBe(200);
			expect(((await response.json()) as { code: unknown }).code).toBe("EXPLAINED");
		}
	});

	test("paths that are not exactly the operation stay the existing unknown-operation 404", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		const reference = await snapshot(
			await handler(request("{}", { url: `${ORIGIN}${MOUNT}/v1/sharing.nope` })),
		);
		expect(reference.status).toBe(404);
		expect(JSON.parse(reference.text)).toEqual({
			error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" },
		});
		for (const path of [
			`${MOUNT}/v1/${OPERATION}/`,
			`${MOUNT}/${OPERATION}`,
			`/other/v1/${OPERATION}`,
			`${MOUNT}/v1/Sharing.explain`,
			`${MOUNT}/v2/${OPERATION}`,
		]) {
			const response = await handler(
				request(json({ resource: project, action: "read" }), { url: `${ORIGIN}${path}` }),
			);
			expect(await snapshot(response)).toEqual(reference);
		}
		expect(enabled.audits).toHaveLength(0);
		expect(enabled.limits).toHaveLength(0);
	});
});

// =============================================================================================
// Order: existing admission, authentication, method, CORS and CSRF outcomes come first.
// =============================================================================================

describe("existing checks come first and are unchanged", () => {
	const configurations: readonly [string, () => unknown][] = [
		["enabled", () => lab().sharing],
		["disabled (no inspection configuration)", () => lab({ inspection: false }).sharing],
	];

	for (const [label, rootOf] of configurations) {
		test(`${label}: 401 is the existing unauthenticated response`, async () => {
			const handler = mount(rootOf());
			const reference = await snapshot(
				await handler(
					request(json({ resource: project, action: "read" }), {
						actor: null,
						url: urlOf("sharing.authorize"),
					}),
				),
			);
			expect(reference.status).toBe(401);
			expect(JSON.parse(reference.text)).toEqual({
				error: { code: "UNAUTHENTICATED", message: "No authenticated tenant context" },
			});
			for (const body of [
				json({ resource: project, action: "read" }),
				"{not json",
				json({ resource: project, action: "read", tenantId: TENANT }),
			]) {
				const response = await handler(request(body, { actor: null }));
				expect(await snapshot(response)).toEqual(reference);
			}
		});

		test(`${label}: 405 is the existing wrong-method response`, async () => {
			const handler = mount(rootOf());
			for (const method of ["GET", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
				const hasBody = method !== "GET" && method !== "OPTIONS";
				const body = hasBody ? json({ resource: project, action: "read" }) : undefined;
				const reference = await snapshot(
					await handler(request(body, { method, url: urlOf("sharing.authorize") })),
				);
				expect(reference.status).toBe(405);
				expect(JSON.parse(reference.text)).toEqual({
					error: { code: "METHOD_NOT_ALLOWED", message: "Use POST" },
				});
				expect(await snapshot(await handler(request(body, { method })))).toEqual(reference);
			}
		});

		test(`${label}: CSRF refusal is the existing 403`, async () => {
			const handler = mount(rootOf());
			for (const headers of [
				{ origin: "https://evil.example" },
				{ origin: "null" },
				{ "sec-fetch-site": "cross-site" },
				{ "sec-fetch-site": "same-site" },
			]) {
				const body = json({ resource: project, action: "read" });
				const reference = await snapshot(
					await handler(request(body, { headers, url: urlOf("sharing.authorize") })),
				);
				expect(reference.status).toBe(403);
				expect(await snapshot(await handler(request(body, { headers })))).toEqual(reference);
			}
		});

		test(`${label}: CORS preflight and refusals are what they are for other operations`, async () => {
			const cors = { origins: ["https://ui.example"], credentials: true, maxAgeSeconds: 60 };
			const handler = mount(rootOf(), { cors });
			for (const headers of [
				{ origin: "https://ui.example", "access-control-request-method": "POST" },
				{ origin: "https://other.example" },
			]) {
				const reference = await snapshot(
					await handler(
						request(undefined, { method: "OPTIONS", headers, url: urlOf("sharing.authorize") }),
					),
				);
				const response = await snapshot(
					await handler(request(undefined, { method: "OPTIONS", headers })),
				);
				expect(response).toEqual(reference);
			}
			const refused = await snapshot(
				await handler(
					request(json({ resource: project, action: "read" }), {
						headers: { origin: "https://evil.example" },
					}),
				),
			);
			expect(refused).toEqual(
				await snapshot(
					await handler(
						request(json({ resource: project, action: "read" }), {
							headers: { origin: "https://evil.example" },
							url: urlOf("sharing.authorize"),
						}),
					),
				),
			);
		});
	}

	test("an allowed CORS origin gets the same CORS headers on explain responses as elsewhere", async () => {
		const cors = { origins: ["https://ui.example"], credentials: true };
		const corsHeaders = (response: Response) => ({
			origin: response.headers.get("access-control-allow-origin"),
			vary: response.headers.get("vary"),
			credentials: response.headers.get("access-control-allow-credentials"),
		});
		for (const root of [lab().sharing, lab({ inspection: false }).sharing]) {
			const handler = mount(root, { cors });
			const headers = { origin: "https://ui.example" };
			const reference = corsHeaders(
				await handler(
					request(json({ resource: project, action: "read" }), {
						headers,
						url: urlOf("sharing.authorize"),
					}),
				),
			);
			expect(reference.origin).toBe("https://ui.example");
			const explained = await handler(
				request(json({ resource: project, action: "read" }), { headers }),
			);
			expect(corsHeaders(explained)).toEqual(reference);
		}
	});

	test("enabled: a wrong content type is the existing 415, revealing nothing about inspection", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		for (const contentType of [
			"text/plain",
			"application/json; charset=latin1",
			"application/xml",
		]) {
			const headers = { "content-type": contentType };
			const body = json({ resource: project, action: "read" });
			const reference = await snapshot(
				await handler(request(body, { headers, url: urlOf("sharing.authorize") })),
			);
			expect(reference.status).toBe(415);
			expect(await snapshot(await handler(request(body, { headers })))).toEqual(reference);
		}
		expect(enabled.limits).toHaveLength(0);
		expect(enabled.audits).toHaveLength(0);
	});

	test("enabled: authentication is decided before the body is judged", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		const oversized = "x".repeat(CAP + 1);
		const response = await handler(request(oversized, { actor: null }));
		expect(response.status).toBe(401);
		const invalid = await handler(request(json({ resource: project }), { actor: null }));
		expect(invalid.status).toBe(401);
		expect(enabled.limits).toHaveLength(0);
	});
});

// =============================================================================================
// The disabled rule.
// =============================================================================================

describe("disabled inspection", () => {
	test("a root without an inspection configuration answers the fixed private 404", async () => {
		const disabled = lab({ inspection: false });
		expect(disabled.sharing.inspectionEnabled).toBe(false);
		const handler = mount(disabled.sharing);
		for (const body of [
			json({ resource: project, action: "read" }),
			json({ resource: project, action: "read", subject: viewer }),
			json({ resource: missing, action: "read" }),
			json({ nonsense: true }),
			"{not json",
			"",
		]) {
			await expectFixed(await handler(request(body)), 404, PRIVATE);
		}
	});

	test("disabled never reads the body: no pull, not used, even when oversized or endless", async () => {
		const disabled = lab({ inspection: false });
		const handler = mount(disabled.sharing);
		const cases = [
			{ source: { bytes: 10 }, headers: {} },
			{ source: { bytes: CAP + 1 }, headers: {} },
			{ source: { bytes: 70_000 }, headers: { "content-length": "70000" } },
			{ source: "endless" as const, headers: {} },
		];
		for (const { source, headers } of cases) {
			const tracked = trackedStream(source);
			const sent = request(tracked.stream, { headers });
			await expectFixed(await handler(sent), 404, PRIVATE);
			expect(tracked.stats.pulls).toBe(0);
			expect(sent.bodyUsed).toBe(false);
		}
	});

	test("disabled is decided without the limiter, the audit sink, or explain", async () => {
		// A structural root over a fully configured instance, whose capability flag says disabled.
		const enabled = lab();
		const explainCalls: unknown[] = [];
		const root = {
			inspectionEnabled: false,
			forTenant(context: TenantContext) {
				const tenant = enabled.sharing.forTenant(context);
				return {
					explain: (input: never) => {
						explainCalls.push(input);
						return tenant.explain(input);
					},
				};
			},
		};
		const handler = mount(root);
		await expectFixed(
			await handler(request(json({ resource: project, action: "read", subject: viewer }))),
			404,
			PRIVATE,
		);
		expect(explainCalls).toHaveLength(0);
		expect(enabled.limits).toHaveLength(0);
		expect(enabled.audits).toHaveLength(0);
	});

	test("anything but inspectionEnabled === true is disabled", async () => {
		const flags: readonly { readonly value?: unknown }[] = [
			{},
			{ value: undefined },
			{ value: false },
			{ value: null },
			{ value: "true" },
			{ value: 1 },
			{ value: {} },
			{ value: [true] },
		];
		for (const flag of flags) {
			const { root, calls } = double(() => ({ ok: false, code: "RATE_LIMITED" }), flag);
			const handler = mount(root);
			const tracked = trackedStream({ bytes: 32 });
			const sent = request(tracked.stream);
			await expectFixed(await handler(sent), 404, PRIVATE);
			expect(calls.explain).toHaveLength(0);
			expect(tracked.stats.pulls).toBe(0);
			expect(sent.bodyUsed).toBe(false);
		}
	});

	test("the flag is captured once at construction: enabling it later changes nothing", async () => {
		const flag = { value: false as unknown };
		const { root, calls } = double(() => ({ ok: false, code: "RATE_LIMITED" }), flag);
		const handler = mount(root);
		root.inspectionEnabled = true;
		await expectFixed(
			await handler(request(json({ resource: project, action: "read" }))),
			404,
			PRIVATE,
		);
		expect(calls.explain).toHaveLength(0);
	});

	test("the flag is captured once at construction: disabling it later changes nothing", async () => {
		const { root, calls } = double(() => ({ ok: false, code: "RATE_LIMITED" }));
		const handler = mount(root);
		root.inspectionEnabled = false;
		await expectFixed(
			await handler(request(json({ resource: project, action: "read" }))),
			429,
			LIMITED,
		);
		expect(calls.explain).toHaveLength(1);
	});
});

// =============================================================================================
// The 8 KiB body cap.
// =============================================================================================

describe("the 8 KiB body cap", () => {
	test("a body of exactly 8192 bytes is read and answered", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		const body = padded({ resource: project, action: "read", subject: viewer }, CAP);
		const response = await handler(request(body));
		expect(response.status).toBe(200);
		expect(((await response.json()) as { code: unknown }).code).toBe("EXPLAINED");
		const declared = await handler(request(body, { headers: { "content-length": String(CAP) } }));
		expect(declared.status).toBe(200);
		// Exactly 8192 bytes of invalid JSON is judged as JSON, not as too large.
		const invalid = await handler(request("x".repeat(CAP)));
		expect(invalid.status).toBe(400);
	});

	test("8193 bytes is the existing transport 413, decided before parsing", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		const responses = [
			// Invalid JSON, so a parse-first implementation would answer 400.
			await handler(request("x".repeat(CAP + 1))),
			await handler(
				request("x".repeat(CAP + 1), { headers: { "content-length": String(CAP + 1) } }),
			),
			// Valid input padded past the cap.
			await handler(request(padded({ resource: project, action: "read" }, CAP + 1))),
			// No declared length: enforced while reading.
			await handler(request(trackedStream({ bytes: CAP + 1 }).stream)),
		];
		for (const response of responses) {
			expect(response.status).toBe(413);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(isJsonContentType(response.headers.get("content-type"))).toBe(true);
			const body = (await response.json()) as { error: Record<string, unknown> };
			expect(Object.keys(body)).toEqual(["error"]);
			expect(Object.keys(body.error).sort()).toEqual(["code", "message"]);
			expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
			expect(typeof body.error.message).toBe("string");
		}
		expect(enabled.limits).toHaveLength(0);
		expect(enabled.audits).toHaveLength(0);
	});

	test("the cap is enforced while reading: an endless body stops near 8 KiB, not 64 KiB", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		const tracked = trackedStream("endless");
		const response = await handler(request(tracked.stream));
		expect(response.status).toBe(413);
		expect(((await response.json()) as { error: { code: unknown } }).error.code).toBe(
			"PAYLOAD_TOO_LARGE",
		);
		expect(tracked.stats.delivered).toBeGreaterThan(CAP);
		expect(tracked.stats.delivered).toBeLessThan(65_536);
	});

	test("an over-cap body never reaches explain", async () => {
		const { root, calls } = double(() => ({ ok: false, code: "RATE_LIMITED" }));
		const handler = mount(root);
		const response = await handler(request(padded({ resource: project, action: "read" }, CAP + 1)));
		expect(response.status).toBe(413);
		expect(calls.explain).toHaveLength(0);
	});

	test("other operations keep their own limit", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		for (const size of [CAP + 1, 20_000, 65_536]) {
			const response = await handler(
				request(padded({ resource: project, action: "read" }, size), {
					url: urlOf("sharing.authorize"),
				}),
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ allowed: true, code: "ALLOWED" });
		}
		const over = await handler(
			request(padded({ resource: project, action: "read" }, 65_537), {
				url: urlOf("sharing.authorize"),
			}),
		);
		expect(over.status).toBe(413);
		expect(await over.json()).toEqual({
			error: { code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds 65536 bytes" },
		});
	});
});

// =============================================================================================
// The body is exactly the library input.
// =============================================================================================

describe("the body is exactly the library explain input", () => {
	const INVALID_BODIES: readonly [string, unknown][] = [
		["tenantId key", { resource: project, action: "read", tenantId: TENANT }],
		[
			"tenantId key naming another tenant",
			{ resource: project, action: "read", tenantId: OTHER_TENANT },
		],
		["actor key", { resource: project, action: "read", actor: owner }],
		["context key", { resource: project, action: "read", context: { tenantId: TENANT } }],
		["assignments key", { resource: project, action: "read", assignments: [] }],
		["timestamp key", { resource: project, action: "read", timestamp: 0 }],
		["arbitrary unknown key", { resource: project, action: "read", extra: 1 }],
		["empty object", {}],
		["missing action", { resource: project }],
		["missing resource", { action: "read" }],
		["resource as a string", { resource: "project-1", action: "read" }],
		["resource null", { resource: null, action: "read" }],
		["resource missing id", { resource: { type: "project" }, action: "read" }],
		["resource with an extra key", { resource: { ...project, extra: 1 }, action: "read" }],
		["resource id as a number", { resource: { type: "project", id: 1 }, action: "read" }],
		["action as a number", { resource: project, action: 1 }],
		["action null", { resource: project, action: null }],
		["unknown action", { resource: project, action: "delete" }],
		["unknown resource type", { resource: { type: "folder", id: "f" }, action: "read" }],
		["subject as a string", { resource: project, action: "read", subject: "viewer" }],
		["subject null", { resource: project, action: "read", subject: null }],
		["subject missing id", { resource: project, action: "read", subject: { type: "user" } }],
		["field as a number", { resource: project, action: "update", field: 1 }],
		["field null", { resource: project, action: "update", field: null }],
		["wildcard field", { resource: project, action: "update", field: "title.*" }],
		["top-level array", [{ resource: project, action: "read" }]],
		["top-level null", null],
		["top-level number", 1],
		["top-level string", "sharing.explain"],
		["top-level boolean", true],
	];

	for (const [label, body] of INVALID_BODIES) {
		test(`${label} is the fixed 400`, async () => {
			const enabled = lab();
			const handler = mount(enabled.sharing);
			const text = await expectFixed(await handler(request(json(body))), 400, INVALID);
			expect(containsAny(text, SECRET_VALUES)).toEqual([]);
			expect(enabled.limits).toHaveLength(0);
			expect(enabled.audits).toHaveLength(0);
		});
	}

	test("malformed JSON is a 400 INVALID_REQUEST from transport validation, with no detail", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		for (const body of ["{", "", "{'resource':1}", '{"resource":'] as const) {
			const response = await handler(request(body));
			expect(response.status).toBe(400);
			expect(response.headers.get("cache-control")).toBe("no-store");
			const parsed = (await response.json()) as { error: Record<string, unknown> };
			expect(Object.keys(parsed)).toEqual(["error"]);
			expect(Object.keys(parsed.error).sort()).toEqual(["code", "message"]);
			expect(parsed.error.code).toBe("INVALID_REQUEST");
		}
		const invalidUtf8 = await handler(request(Uint8Array.from([0xff, 0xfe, 0x7b])));
		expect(invalidUtf8.status).toBe(400);
		expect(((await invalidUtf8.json()) as { error: { code: unknown } }).error.code).toBe(
			"INVALID_REQUEST",
		);
		expect(enabled.limits).toHaveLength(0);
	});

	test("tenant and actor come only from the authenticated binding", async () => {
		const enabled = lab();
		const recorded = recording(enabled.sharing);
		const handler = mount(recorded.root);
		const response = await handler(request(json({ resource: project, action: "read" })));
		expect(response.status).toBe(200);
		const body = (await response.json()) as { explanation: { target: unknown } };
		// The default target is the bound actor.
		expect(body.explanation.target).toEqual(owner);
		expect(recorded.contexts).toEqual([{ tenantId: TENANT, actor: owner }]);
		expect(enabled.audits).toHaveLength(1);
		expect(enabled.audits[0]?.tenantId).toBe(TENANT);
		expect(enabled.audits[0]?.actor).toEqual(owner);

		// The same body from a binding without the inspect permission is the private 404.
		await expectFixed(
			await handler(request(json({ resource: project, action: "read" }), { actor: "viewer" })),
			404,
			PRIVATE,
		);
		// Naming a privileged actor or another tenant in the body is refused, never honoured.
		await expectFixed(
			await handler(
				request(json({ resource: project, action: "read", actor: owner }), { actor: "viewer" }),
			),
			400,
			INVALID,
		);
		await expectFixed(
			await handler(request(json({ resource: foreign, action: "read", tenantId: OTHER_TENANT }))),
			400,
			INVALID,
		);
		for (const context of recorded.contexts) {
			const bound: unknown[] = [
				{ tenantId: TENANT, actor: owner },
				{ tenantId: TENANT, actor: viewer },
			];
			expect(bound).toContainEqual(context);
		}
		expect(enabled.audits).toHaveLength(1);
	});

	test("subject and field are passed through to the library", async () => {
		const enabled = lab();
		const recorded = recording(enabled.sharing);
		const handler = mount(recorded.root);
		const response = await handler(
			request(json({ resource: project, action: "update", subject: editor, field: "title" })),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			explanation: { target: unknown; field: unknown; action: unknown; resource: unknown };
		};
		expect(body.explanation.target).toEqual(editor);
		expect(body.explanation.field).toBe("title");
		expect(body.explanation.action).toBe("update");
		expect(body.explanation.resource).toEqual(project);
	});
});

// =============================================================================================
// Responses through the real library.
// =============================================================================================

describe("responses through the real library", () => {
	test("200 is exactly { ok, code, explanation } and equals what the library returned", async () => {
		const enabled = lab();
		const recorded = recording(enabled.sharing);
		const handler = mount(recorded.root);
		const inputs = [
			{ resource: project, action: "read", subject: viewer },
			{ resource: project, action: "update", subject: editor, field: "title" },
			{ resource: project, action: "update", subject: editor, field: `${SECRET.fieldPattern}.x` },
			{ resource: project, action: "read", subject: stranger },
			{ resource: project, action: "read" },
		];
		for (const [index, input] of inputs.entries()) {
			const response = await handler(request(json(input)));
			const returned = recorded.results[index] as {
				ok: unknown;
				explanation: { inspectionId: string };
			};
			expect(returned.ok).toBe(true);
			const expected = JSON.parse(JSON.stringify(returned)) as unknown;
			const text = await expectFixed(response, 200, expected);
			const parsed = JSON.parse(text) as Record<string, unknown>;
			expect(Object.keys(parsed).sort()).toEqual(["code", "explanation", "ok"]);
			expect(parsed.ok).toBe(true);
			expect(parsed.code).toBe("EXPLAINED");
			expect(enabled.audits[index]?.inspectionId).toBe(returned.explanation.inspectionId);
			expect(enabled.audits[index]?.outcome).toBe("explained");
		}
		// The denial of a valid target is an explained decision, not an error.
		const stranger200 = recorded.results[3] as { explanation: { decision: { allowed: unknown } } };
		expect(stranger200.explanation.decision.allowed).toBe(false);
	});

	test("the success body carries no planted secret", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		for (const input of [
			{ resource: project, action: "read", subject: viewer },
			{ resource: project, action: "update", subject: editor, field: "title" },
			{ resource: project, action: "update", subject: editor },
			{ resource: project, action: "read" },
		]) {
			const response = await handler(request(json(input)));
			expect(response.status).toBe(200);
			const text = await response.text();
			expect(containsAny(text, SECRET_VALUES)).toEqual([]);
			expect(containsAny(headerList(response).join("\n"), SECRET_VALUES)).toEqual([]);
		}
	});

	test("a missing resource, another tenant's resource, and a denied inspector are the private 404", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		const cases: readonly [string, unknown][] = [
			["owner", { resource: missing, action: "read" }],
			["owner", { resource: foreign, action: "read" }],
			["viewer", { resource: project, action: "read", subject: editor }],
			["editor", { resource: project, action: "read" }],
			["stranger", { resource: project, action: "read", subject: viewer }],
		];
		for (const [actor, body] of cases) {
			await expectFixed(await handler(request(json(body), { actor })), 404, PRIVATE);
		}
		expect(enabled.audits).toHaveLength(0);
	});

	test("an unavailable target is the private 404", async () => {
		const enabled = lab();
		const handler = mount(enabled.sharing);
		await expectFixed(
			await handler(request(json({ resource: project, action: "read", subject: ghost }))),
			404,
			PRIVATE,
		);
		expect(enabled.audits.map((event) => event.outcome)).toEqual(["target_unavailable"]);
	});

	test("a limiter refusal is the fixed 429", async () => {
		const refused = lab({ limiter: async () => ({ allowed: false }) });
		const handler = mount(refused.sharing);
		await expectFixed(
			await handler(request(json({ resource: project, action: "read", subject: viewer }))),
			429,
			LIMITED,
		);
		expect(refused.audits).toHaveLength(0);
	});

	test("a failing audit sink or limiter is the fixed 503 with no exception text", async () => {
		const message = "SENTINEL-HOOK-FAILURE-91aa";
		const failures = [
			lab({
				append: async () => {
					throw new Error(message);
				},
			}),
			lab({
				append: () => Promise.reject(new TypeError(message)),
			}),
			lab({
				limiter: async () => {
					throw new Error(message);
				},
			}),
		];
		for (const failing of failures) {
			const handler = mount(failing.sharing);
			const response = await handler(
				request(json({ resource: project, action: "read", subject: viewer })),
			);
			const headers = headerList(response).join("\n");
			const text = await expectFixed(response, 503, UNAVAILABLE);
			expect(text).not.toContain(message);
			expect(headers).not.toContain(message);
			expect(containsAny(text, SECRET_VALUES)).toEqual([]);
		}
	});

	test("disabled, private denial and target unavailable are byte-identical, headers included", async () => {
		for (const options of [
			{},
			{ cors: { origins: ["https://ui.example"], credentials: true } },
		] as const) {
			const headers: Record<string, string> =
				"cors" in options ? { origin: "https://ui.example" } : {};
			const disabled = mount(lab({ inspection: false }).sharing, options);
			const enabled = mount(lab().sharing, options);
			const snapshots = [
				await snapshot(
					await disabled(
						request(json({ resource: project, action: "read", subject: viewer }), { headers }),
					),
				),
				await snapshot(
					await enabled(request(json({ resource: missing, action: "read" }), { headers })),
				),
				await snapshot(
					await enabled(
						request(json({ resource: foreign, action: "read", subject: viewer }), { headers }),
					),
				),
				await snapshot(
					await enabled(
						request(json({ resource: project, action: "read", subject: owner }), {
							headers,
							actor: "viewer",
						}),
					),
				),
				await snapshot(
					await enabled(
						request(json({ resource: project, action: "read", subject: ghost }), { headers }),
					),
				),
			];
			const [first, ...rest] = snapshots;
			expect(first?.status).toBe(404);
			expect(JSON.parse(first?.text ?? "null")).toEqual(PRIVATE);
			for (const other of rest) expect(other).toEqual(first as Snapshot);
		}
	});
});

// =============================================================================================
// Every library code through a sharing-root double.
// =============================================================================================

describe("every library outcome maps to its fixed response", () => {
	const mapped: readonly [string, unknown, number, unknown][] = [
		["INVALID_REQUEST", { ok: false, code: "INVALID_REQUEST" }, 400, INVALID],
		["INSPECTION_DISABLED", { ok: false, code: "INSPECTION_DISABLED" }, 404, PRIVATE],
		["NOT_FOUND_OR_DENIED", { ok: false, code: "NOT_FOUND_OR_DENIED" }, 404, PRIVATE],
		["TARGET_UNAVAILABLE", { ok: false, code: "TARGET_UNAVAILABLE" }, 404, PRIVATE],
		["RATE_LIMITED", { ok: false, code: "RATE_LIMITED" }, 429, LIMITED],
		["INSPECTION_UNAVAILABLE", { ok: false, code: "INSPECTION_UNAVAILABLE" }, 503, UNAVAILABLE],
	];

	for (const [label, result, status, body] of mapped) {
		for (const settle of ["resolved", "frozen", "synchronous"] as const) {
			test(`${label} (${settle}) is ${status}`, async () => {
				const value = settle === "frozen" ? Object.freeze({ ...(result as object) }) : result;
				const { root, calls } = double(() =>
					settle === "synchronous" ? value : Promise.resolve(value),
				);
				const handler = mount(root);
				await expectFixed(
					await handler(request(json({ resource: project, action: "read", subject: viewer }))),
					status,
					body,
				);
				expect(calls.explain).toHaveLength(1);
			});
		}
	}

	test("the three 404 codes from the library are byte-identical", async () => {
		const snapshots: Snapshot[] = [];
		for (const code of ["INSPECTION_DISABLED", "NOT_FOUND_OR_DENIED", "TARGET_UNAVAILABLE"]) {
			const { root } = double(async () => ({ ok: false, code }));
			const handler = mount(root);
			snapshots.push(
				await snapshot(await handler(request(json({ resource: project, action: "read" })))),
			);
		}
		const disabled = mount(double(async () => ({ ok: true }), { value: false }).root);
		snapshots.push(
			await snapshot(await disabled(request(json({ resource: project, action: "read" })))),
		);
		const [first, ...rest] = snapshots;
		for (const other of rest) expect(other).toEqual(first as Snapshot);
		expect(first?.text.includes("TARGET_UNAVAILABLE")).toBe(false);
		expect(first?.text.includes("INSPECTION_DISABLED")).toBe(false);
	});

	test("explain receives exactly the parsed body as its input", async () => {
		const { root, calls } = double(async () => ({ ok: false, code: "RATE_LIMITED" }));
		const handler = mount(root);
		const input = { resource: project, action: "update", subject: editor, field: "title" };
		expect((await handler(request(json(input)))).status).toBe(429);
		expect(calls.explain).toEqual([input]);
		expect(calls.forTenant).toEqual([{ tenantId: TENANT, actor: owner }]);
	});

	test("a thrown or rejected explain is the fixed 503 with the exception text nowhere", async () => {
		const sentinel = "SENTINEL-EXCEPTION-TEXT-5f2b";
		const behaviours: readonly ExplainBehaviour[] = [
			() => {
				throw new Error(sentinel);
			},
			() => {
				throw new TypeError(sentinel);
			},
			() => {
				throw sentinel;
			},
			() => {
				throw { message: sentinel, toString: () => sentinel };
			},
			() => Promise.reject(new Error(sentinel)),
			() => Promise.reject(sentinel),
			async () => {
				await Promise.resolve();
				throw new RangeError(sentinel);
			},
		];
		for (const behaviour of behaviours) {
			const { root, calls } = double(behaviour);
			const handler = mount(root);
			const response = await handler(request(json({ resource: project, action: "read" })));
			const headers = headerList(response).join("\n");
			const text = await expectFixed(response, 503, UNAVAILABLE);
			expect(text).not.toContain(sentinel);
			expect(headers).not.toContain(sentinel);
			expect(calls.explain).toHaveLength(1);
		}
	});

	test("a malformed explain result is the fixed 503", async () => {
		const sentinel = "SENTINEL-MALFORMED-RESULT-3c71";
		const malformed: readonly unknown[] = [
			undefined,
			null,
			sentinel,
			42,
			true,
			[],
			[{ ok: false, code: "RATE_LIMITED" }],
			{},
			{ ok: true },
			{ ok: true, code: "EXPLAINED" },
			{ ok: true, code: "EXPLAINED", explanation: null },
			{ ok: true, code: "EXPLAINED", explanation: sentinel },
			{ ok: true, code: "RATE_LIMITED" },
			{ ok: true, code: "NOT_FOUND_OR_DENIED" },
			{ ok: false },
			{ ok: false, code: sentinel },
			{ ok: false, code: "EXPLAINED" },
			{ ok: false, code: 404 },
			{ ok: false, code: null },
			{ ok: "false", code: "RATE_LIMITED" },
			{ ok: 0, code: "NOT_FOUND_OR_DENIED" },
			{ code: "RATE_LIMITED" },
		];
		for (const value of malformed) {
			const { root } = double(async () => value);
			const handler = mount(root);
			const response = await handler(request(json({ resource: project, action: "read" })));
			const text = await expectFixed(response, 503, UNAVAILABLE);
			expect(text).not.toContain(sentinel);
		}
	});

	test("extra keys on a library error never reach the response", async () => {
		const sentinel = "SENTINEL-EXTRA-KEY-8e4d";
		for (const code of [
			"INVALID_REQUEST",
			"INSPECTION_DISABLED",
			"NOT_FOUND_OR_DENIED",
			"TARGET_UNAVAILABLE",
			"RATE_LIMITED",
			"INSPECTION_UNAVAILABLE",
		]) {
			const { root } = double(async () => ({
				ok: false,
				code,
				message: sentinel,
				cause: new Error(sentinel),
				detail: { secret: sentinel },
			}));
			const handler = mount(root);
			const response = await handler(request(json({ resource: project, action: "read" })));
			const text = await response.text();
			expect(text).not.toContain(sentinel);
			expect(headerList(response).join("\n")).not.toContain(sentinel);
			// Either the code's own fixed body or the unavailable body; nothing else.
			expect([INVALID, PRIVATE, LIMITED, UNAVAILABLE]).toContainEqual(JSON.parse(text));
			expect([400, 404, 429, 503]).toContain(response.status);
			expect(response.headers.get("cache-control")).toBe("no-store");
		}
	});
});

// =============================================================================================
// No query or body logging.
// =============================================================================================

describe("no query or body logging", () => {
	test("console output never carries the request body or query of this operation", async () => {
		const bodySentinel = "SENTINEL-BODY-LOG-6a0e";
		const querySentinel = "SENTINEL-QUERY-LOG-b19f";
		const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
		const spies = methods.map((method) => spyOn(console, method).mockImplementation(() => {}));
		try {
			const roots: unknown[] = [
				lab().sharing,
				lab({ inspection: false }).sharing,
				double(() => {
					throw new Error("explain failed");
				}).root,
				double(async () => null).root,
			];
			for (const root of roots) {
				// No onInternalError: the handler's default reporter is in effect.
				const handler = createSharingHandler({
					sharing: root as ResourceSharing<SharingResourceConfigurations>,
					basePath: MOUNT,
					getContext: (candidate) => CONTEXTS.get(candidate.headers.get("x-test-actor") ?? ""),
				});
				for (const body of [
					json({ resource: project, action: "read", subject: { type: "user", id: bodySentinel } }),
					json({ resource: project, action: "read", note: bodySentinel }),
					json({ resource: { type: "project", id: bodySentinel }, action: "read" }),
					`{"${bodySentinel}"`,
				]) {
					await (await handler(request(body, { url: `${EXPLAIN_URL}?q=${querySentinel}` }))).text();
				}
			}
			for (const spy of spies) {
				for (const call of spy.mock.calls) {
					const rendered = call.map((argument) => Bun.inspect(argument)).join(" ");
					expect(rendered).not.toContain(bodySentinel);
					expect(rendered).not.toContain(querySentinel);
				}
			}
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});
});

// =============================================================================================
// Ordinary endpoints are unchanged with inspection enabled.
// =============================================================================================

describe("ordinary endpoints are unchanged with inspection enabled", () => {
	test("same statuses, bodies and headers with and without an inspection configuration", async () => {
		const run = async (root: unknown) => {
			const handler = mount(root, { cors: { origins: ["https://ui.example"] } });
			const plan: readonly [string, string, BodyInit | undefined, SendOptions][] = [
				["sharing.authorize", "owner", json({ resource: project, action: "read" }), {}],
				["sharing.authorize", "viewer", json({ resource: project, action: "read" }), {}],
				["sharing.authorize", "editor", json({ resource: project, action: "update" }), {}],
				["sharing.authorize", "stranger", json({ resource: project, action: "read" }), {}],
				["sharing.authorize", "owner", json({ resource: missing, action: "read" }), {}],
				["sharing.permissions", "owner", json({ resource: project }), {}],
				["sharing.permissions", "viewer", json({ resource: project }), {}],
				["sharing.describeAccess", "owner", json({ resource: project }), {}],
				["sharing.describeAccess", "viewer", json({ resource: project }), {}],
				[
					"sharing.listAccessible",
					"owner",
					json({ type: "project", action: "read", limit: 50 }),
					{},
				],
				["sharing.auditHistory", "owner", json({ resource: project, limit: 50 }), {}],
				[
					"sharing.execute",
					"owner",
					json({
						command: {
							kind: "grantRole",
							resource: project,
							subject: stranger,
							role: "viewer",
							idempotencyKey: "acceptance-grant",
						},
					}),
					{},
				],
				["sharing.auditHistory", "owner", json({ resource: project, limit: 50 }), {}],
				["sharing.describeAccess", "owner", json({ resource: project }), {}],
				["sharing.authorize", "owner", "[]", {}],
				["sharing.authorize", "owner", "{", {}],
				["sharing.authorize", "owner", json({ resource: project, action: "read", extra: 1 }), {}],
				[
					"sharing.listAccessible",
					"owner",
					json({ type: "project", action: "read", limit: 0 }),
					{},
				],
				["sharing.authorize", "owner", "x".repeat(70_000), {}],
				[
					"sharing.authorize",
					"owner",
					json({ resource: project, action: "read" }),
					{ actor: null },
				],
				["sharing.authorize", "owner", undefined, { method: "GET" }],
				[
					"sharing.authorize",
					"owner",
					json({ resource: project, action: "read" }),
					{ headers: { "content-type": "text/plain" } },
				],
				[
					"sharing.authorize",
					"owner",
					json({ resource: project, action: "read" }),
					{ headers: { origin: "https://evil.example" } },
				],
				[
					"sharing.authorize",
					"owner",
					json({ resource: project, action: "read" }),
					{ headers: { origin: "https://ui.example" } },
				],
				["sharing.nope", "owner", "{}", {}],
			];
			const out: Snapshot[] = [];
			for (const [operation, actor, body, options] of plan) {
				out.push(
					await snapshot(
						await handler(request(body, { actor, url: urlOf(operation), ...options })),
					),
				);
			}
			return out;
		};
		const withInspection = await run(lab().sharing);
		const without = await run(lab({ inspection: false }).sharing);
		expect(withInspection).toHaveLength(without.length);
		for (const [index, snap] of withInspection.entries()) {
			expect({ index, ...snap }).toEqual({ index, ...(without[index] as Snapshot) });
			expect(containsAny(snap.text, SECRET_VALUES)).toEqual([]);
		}
		// Sanity: the plan exercised successes and failures.
		expect(withInspection.map((snap) => snap.status)).toContain(200);
		expect(withInspection.map((snap) => snap.status)).toContain(400);
	});
});
