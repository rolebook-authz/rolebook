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
});

// =============================================================================================
// Order: existing admission, authentication, method, CORS and CSRF outcomes come first.
// =============================================================================================

describe("existing checks come first and are unchanged", () => {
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
});

// =============================================================================================
// The disabled rule.
// =============================================================================================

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
