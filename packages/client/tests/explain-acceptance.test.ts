/**
 * Black-box acceptance tests for the client method `explain` (ROLEBOOK-7), written from the frozen
 * specification alone. Most tests drive the client with a fetch double that returns exact wire
 * responses; the canonical success body is produced by the real library, not written by hand.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createSharingHandler } from "@rolebook/server";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type InspectionAuditEvent,
	type InspectionAuditSink,
	type InspectionLimiter,
	type SharingResourceConfigurations,
	type TenantContext,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { createSharingClient, SharingHttpError } from "../src/index.js";

// ---------------------------------------------------------------------------------------------
// Wire constants from the contract.
// ---------------------------------------------------------------------------------------------

const BASE = "http://app.test/api/sharing";
const EXPLAIN_URL = `${BASE}/v1/sharing.explain`;

const FIXED = Object.freeze({
	INVALID_REQUEST: {
		status: 400,
		body: { error: { code: "INVALID_REQUEST", message: "Invalid request" } },
	},
	NOT_FOUND_OR_DENIED: {
		status: 404,
		body: { error: { code: "NOT_FOUND_OR_DENIED", message: "Not found or denied" } },
	},
	RATE_LIMITED: { status: 429, body: { error: { code: "RATE_LIMITED", message: "Rate limited" } } },
	INSPECTION_UNAVAILABLE: {
		status: 503,
		body: { error: { code: "INSPECTION_UNAVAILABLE", message: "Inspection unavailable" } },
	},
});
type FixedCode = keyof typeof FIXED;
const FIXED_CODES = Object.keys(FIXED) as FixedCode[];
const HIDDEN_CODES: readonly string[] = ["INSPECTION_DISABLED", "TARGET_UNAVAILABLE"];

// ---------------------------------------------------------------------------------------------
// A real library instance, used to produce the canonical success wire body and for end-to-end
// checks through the real server handler.
// ---------------------------------------------------------------------------------------------

const TENANT = "tenant-client-explain";
const START = new Date("2025-01-01T00:00:00.000Z");
const owner = Object.freeze({ type: "user", id: "owner" });
const editor = Object.freeze({ type: "user", id: "editor" });
const viewer = Object.freeze({ type: "user", id: "viewer" });
const ghost = Object.freeze({ type: "user", id: "ghost" });
const project = Object.freeze({ type: "project", id: "project-1" });
const SECRET = "SENTINEL-CLIENT-CONDITION-4be1";

const policy = definePolicy({
	resources: { project: { actions: ["read", "update", "manage_members", "manage_invitations"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update", fields: ["title"] },
			],
		},
		project_viewer: {
			scope: "project",
			rules: [
				{
					effect: "allow",
					permission: "project:read",
					where: { fact: "subject.department", operator: "equals", value: SECRET },
				},
			],
		},
	},
});

const ELIGIBLE = new Set(["owner", "editor", "viewer"]);
const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input): Promise<TenantPrincipal> {
		return {
			eligible: input.tenantId === TENANT && ELIGIBLE.has(input.subject.id),
			subject: {
				type: input.subject.type,
				id: input.subject.id,
				attributes: { department: SECRET },
			},
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		} as TenantPrincipal;
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

function lab(
	options: {
		readonly inspection?: boolean;
		readonly limiter?: InspectionLimiter["acquire"];
		readonly append?: InspectionAuditSink["append"];
	} = {},
) {
	const clock = { now: () => new Date(START) };
	const adapter = createMemorySharingAdapter({ clock });
	adapter.seed({
		tenantId: TENANT,
		resourceId: project.id,
		resource: trustedResource(project),
		owner,
		createdAt: START,
		memberships: [
			{ subject: editor, role: "editor" },
			{ subject: viewer, role: "viewer" },
		],
	});
	const audits: InspectionAuditEvent[] = [];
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
					ownership: "project:manage_members",
				},
				adapter,
			},
		},
	});
	const inspection = {
		audit: {
			append:
				options.append ??
				(async (event: InspectionAuditEvent) => {
					audits.push(event);
				}),
		},
		limiter: {
			acquire: options.limiter ?? (async () => ({ allowed: true as const, release: () => {} })),
		},
	} satisfies { audit: InspectionAuditSink; limiter: InspectionLimiter };
	const sharing = createSharing<SharingResourceConfigurations>({
		definition,
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock,
		...(options.inspection === false ? {} : { inspection }),
	});
	return { sharing, audits };
}

// ---------------------------------------------------------------------------------------------
// The client under test. `explain` is reached by name: the spec does not name its return type.
// ---------------------------------------------------------------------------------------------

type ExplainInput = {
	readonly resource: { readonly type: string; readonly id: string };
	readonly action: string;
	readonly subject?: { readonly type: string; readonly id: string };
	readonly field?: string;
};
interface Explaining {
	explain(input: ExplainInput): Promise<unknown>;
}

interface Exchange {
	readonly url: string;
	readonly method: string;
	readonly contentType: string | null;
	readonly body: string;
}

function clientWith(
	respond: (exchange: Exchange) => Response | Promise<Response>,
	options: { readonly timeoutMs?: number } = {},
): { client: Explaining; seen: Exchange[] } {
	const seen: Exchange[] = [];
	const client = createSharingClient({
		baseUrl: `${BASE}/`,
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
		fetch: async (input, init) => {
			const request = new Request(input, init);
			const exchange: Exchange = {
				url: request.url,
				method: request.method,
				contentType: request.headers.get("content-type"),
				body: await request.text(),
			};
			seen.push(exchange);
			return respond(exchange);
		},
	});
	return { client: client as unknown as Explaining, seen };
}

function answering(status: number, body: string, contentType = "application/json; charset=utf-8") {
	return clientWith(
		() =>
			new Response(body, {
				status,
				headers: { "content-type": contentType, "cache-control": "no-store" },
			}),
	).client;
}

async function settle(promise: Promise<unknown>): Promise<{ value?: unknown; error?: unknown }> {
	try {
		return { value: await promise };
	} catch (error) {
		return { error };
	}
}

/** Asserts a rejection through the existing SharingHttpError, and returns it. */
async function expectRejected(
	promise: Promise<unknown>,
	status: number,
	label: string,
): Promise<SharingHttpError> {
	const outcome = await settle(promise);
	expect({ label, resolved: "value" in outcome }).toEqual({ label, resolved: false });
	expect(outcome.error).toBeInstanceOf(SharingHttpError);
	const error = outcome.error as SharingHttpError;
	expect({ label, status: error.status }).toEqual({ label, status });
	expect(HIDDEN_CODES).not.toContain(error.code);
	return error;
}

const INPUT = Object.freeze({ resource: project, action: "read", subject: viewer });

let SUCCESS_WIRE = "";
let SUCCESS: Record<string, unknown> = {};

beforeAll(async () => {
	const { sharing } = lab();
	const result = await sharing.forTenant({ tenantId: TENANT, actor: owner }).explain(INPUT);
	expect(result.ok).toBe(true);
	SUCCESS_WIRE = JSON.stringify(result);
	SUCCESS = JSON.parse(SUCCESS_WIRE) as Record<string, unknown>;
	expect(SUCCESS_WIRE).not.toContain(SECRET);
});

type JsonObject = Record<string, unknown>;

/** A copy of the canonical success body, edited by `edit`. */
function successWith(
	edit: (body: JsonObject, explanation: JsonObject, decision: JsonObject) => void,
): string {
	const body = JSON.parse(SUCCESS_WIRE) as JsonObject;
	const explanation = body.explanation as JsonObject;
	edit(body, explanation, explanation.decision as JsonObject);
	return JSON.stringify(body);
}

// =============================================================================================
// The request.
// =============================================================================================

describe("the request", () => {
	test("explain POSTs exactly the input as JSON to {baseUrl}/v1/sharing.explain", async () => {
		const inputs: readonly ExplainInput[] = [
			{ resource: project, action: "read" },
			{ resource: project, action: "read", subject: viewer },
			{ resource: project, action: "update", subject: editor, field: "title" },
			{ resource: project, action: "update", field: "body.text" },
		];
		for (const input of inputs) {
			const { client, seen } = clientWith(
				() =>
					new Response(JSON.stringify(FIXED.RATE_LIMITED.body), {
						status: 429,
						headers: { "content-type": "application/json" },
					}),
			);
			await settle(client.explain(input));
			expect(seen).toHaveLength(1);
			const [exchange] = seen;
			expect(exchange?.url).toBe(EXPLAIN_URL);
			expect(exchange?.method).toBe("POST");
			expect(exchange?.contentType?.split(";")[0]?.trim().toLowerCase()).toBe("application/json");
			const sent = JSON.parse(exchange?.body ?? "null") as Record<string, unknown>;
			expect(sent).toEqual(JSON.parse(JSON.stringify(input)));
			expect(Object.keys(sent).sort()).toEqual(Object.keys(input).sort());
		}
	});
});

// =============================================================================================
// The narrowed results.
// =============================================================================================

describe("the narrowed result", () => {
	test("200 with the exact success body returns { ok: true, code: EXPLAINED, explanation }", async () => {
		const result = await answering(200, SUCCESS_WIRE).explain(INPUT);
		expect(result).toEqual(SUCCESS);
		const typed = result as { ok: unknown; code: unknown; explanation: unknown };
		expect(typed.ok).toBe(true);
		expect(typed.code).toBe("EXPLAINED");
		expect(typed.explanation).toEqual(SUCCESS.explanation);
	});

	for (const code of FIXED_CODES) {
		test(`${FIXED[code].status} with the exact ${code} body returns { ok: false, code: ${code} }`, async () => {
			const result = await answering(FIXED[code].status, JSON.stringify(FIXED[code].body)).explain(
				INPUT,
			);
			expect(result).toEqual({ ok: false, code });
			expect(Object.keys(result as object).sort()).toEqual(["code", "ok"]);
		});
	}

	test("the fixed bodies are accepted whatever their key order or whitespace", async () => {
		for (const code of FIXED_CODES) {
			const { error } = FIXED[code].body;
			const reordered = `{ "error" : { "message" : ${JSON.stringify(error.message)} , "code" : ${JSON.stringify(error.code)} } }`;
			const result = await answering(FIXED[code].status, reordered).explain(INPUT);
			expect(result).toEqual({ ok: false, code });
		}
	});
});

// =============================================================================================
// Bodies that are not the contract are rejected through the existing client error type.
// =============================================================================================

describe("rejections", () => {
	test("a 404 with any body other than the fixed private body is rejected", async () => {
		const bodies = [
			'{"error":{"code":"UNKNOWN_OPERATION","message":"Unknown operation"}}',
			'{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found"}}',
			'{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied","issues":[]}}',
			'{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied","cause":"x"}}',
			'{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied"},"extra":1}',
			'{"error":{"code":"NOT_FOUND_OR_DENIED"}}',
			'{"error":{"code":"TARGET_UNAVAILABLE","message":"Not found or denied"}}',
			'{"error":{"code":"INSPECTION_DISABLED","message":"Not found or denied"}}',
			'{"error":{"code":"TARGET_UNAVAILABLE","message":"Target unavailable"}}',
			'{"error":{"code":"INSPECTION_DISABLED","message":"Inspection disabled"}}',
			'{"ok":false,"code":"NOT_FOUND_OR_DENIED"}',
			'{"ok":false,"code":"TARGET_UNAVAILABLE"}',
			'{"ok":false,"code":"INSPECTION_DISABLED"}',
			"<html><body>Not Found</body></html>",
			"",
			"null",
			"{}",
		];
		for (const body of bodies) {
			await expectRejected(answering(404, body).explain(INPUT), 404, body);
		}
	});

	test("a 200 with a wrong or extended shape is rejected as UNEXPECTED_RESPONSE", async () => {
		const bodies: readonly string[] = [
			"",
			"null",
			"<html>Sign in</html>",
			"[]",
			'{"ok":true,"code":"EXPLAINED"}',
			'{"ok":false,"code":"NOT_FOUND_OR_DENIED"}',
			'{"ok":false,"code":"TARGET_UNAVAILABLE"}',
			'{"ok":false,"code":"INSPECTION_DISABLED"}',
			'{"ok":false,"code":"RATE_LIMITED"}',
			JSON.stringify(FIXED.NOT_FOUND_OR_DENIED.body),
			JSON.stringify(FIXED.INVALID_REQUEST.body),
			successWith((body) => {
				body.extra = true;
			}),
			successWith((body) => {
				body.ok = "true";
			}),
			successWith((body) => {
				body.code = "ALLOWED";
			}),
			successWith((body) => {
				body.ok = false;
			}),
			successWith((body) => {
				body.explanation = null;
			}),
			successWith((_body, explanation) => {
				explanation.debug = "x";
			}),
			successWith((_body, explanation) => {
				delete explanation.inspectionId;
			}),
			successWith((_body, explanation) => {
				delete explanation.decision;
			}),
			successWith((_body, explanation) => {
				explanation.schema = "rolebook-inspection-v2";
			}),
			successWith((_body, explanation) => {
				explanation.version = 2;
			}),
			successWith((_body, explanation) => {
				explanation.version = "1";
			}),
			successWith((_body, explanation) => {
				explanation.mode = "historical";
			}),
			successWith((_body, explanation) => {
				explanation.evaluatedAt = "2025-01-01T00:00:00.000Z";
			}),
			successWith((_body, explanation) => {
				explanation.capture = { consistency: "transactional" };
			}),
			successWith((_body, _explanation, decision) => {
				decision.allowed = "true";
			}),
			successWith((_body, _explanation, decision) => {
				decision.where = { fact: "subject.department" };
			}),
			successWith((_body, _explanation, decision) => {
				decision.trace = "none";
			}),
			successWith((_body, _explanation, decision) => {
				const [entry] = decision.trace as JsonObject[];
				if (entry === undefined) throw new Error("the canonical success has no trace entry");
				entry.reason = "free text";
			}),
			successWith((_body, explanation) => {
				explanation.redactionVersion = 2;
			}),
		];
		for (const body of bodies) {
			const error = await expectRejected(answering(200, body).explain(INPUT), 200, body);
			expect({ body, code: error.code }).toEqual({ body, code: "UNEXPECTED_RESPONSE" });
		}
	});

	test("an unknown error code is rejected", async () => {
		for (const [status, code] of [
			[400, "NOPE"],
			[404, "NOPE"],
			[429, "TOO_MANY"],
			[503, "UNAVAILABLE"],
			[400, "INSPECTION_DISABLED"],
			[404, "TARGET_UNAVAILABLE"],
		] as const) {
			const body = JSON.stringify({ error: { code, message: "Invalid request" } });
			await expectRejected(answering(status, body).explain(INPUT), status, body);
		}
	});

	test("a mismatched status and code pair is rejected", async () => {
		const statuses = [200, 400, 401, 403, 404, 409, 413, 429, 500, 502, 503];
		for (const code of FIXED_CODES) {
			for (const status of statuses) {
				if (status === FIXED[code].status) continue;
				const body = JSON.stringify(FIXED[code].body);
				await expectRejected(answering(status, body).explain(INPUT), status, `${status} ${code}`);
			}
		}
	});

	test("a fixed code with any other message or extra member is rejected", async () => {
		for (const code of FIXED_CODES) {
			const { status, body } = FIXED[code];
			const variants = [
				{ error: { code, message: `${body.error.message}.` } },
				{ error: { code, message: body.error.message.toLowerCase() } },
				{ error: { code, message: "" } },
				{ error: { code } },
				{ error: { code, message: body.error.message, issues: [] } },
				{ error: { code, message: body.error.message, issues: [{ path: "", message: "x" }] } },
				{ error: { code, message: body.error.message, cause: "x" } },
				{ error: { code, message: body.error.message }, ok: false },
				{ ok: false, code },
			];
			for (const variant of variants) {
				const text = JSON.stringify(variant);
				await expectRejected(answering(status, text).explain(INPUT), status, text);
			}
		}
		// The existing transport 400 bodies are not the inspection result either.
		for (const message of [
			"Request body is not valid JSON",
			"Request body is not valid UTF-8",
			"Request body must be a JSON object",
		]) {
			const text = JSON.stringify({ error: { code: "INVALID_REQUEST", message } });
			await expectRejected(answering(400, text).explain(INPUT), 400, text);
		}
	});

	test("existing authentication, CSRF, media type, body-limit and internal errors stay SharingHttpError", async () => {
		const cases: readonly [number, string, string][] = [
			[401, "UNAUTHENTICATED", "No authenticated tenant context"],
			[403, "CSRF", "Cross-site request refused"],
			[405, "METHOD_NOT_ALLOWED", "Use POST"],
			[413, "PAYLOAD_TOO_LARGE", "Request body exceeds 8192 bytes"],
			[413, "PAYLOAD_TOO_LARGE", "Request body exceeds 65536 bytes"],
			[415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json"],
			[500, "INTERNAL", "Internal error"],
		];
		for (const [status, code, message] of cases) {
			const body = JSON.stringify({ error: { code, message } });
			const error = await expectRejected(answering(status, body).explain(INPUT), status, body);
			const observed: unknown = { status, code: error.code, name: error.name };
			expect(observed).toEqual({
				status,
				code,
				name: "SharingHttpError",
			});
		}
	});

	test("a network failure propagates as it does for every other operation", async () => {
		const failure = new Error("network down");
		const client = createSharingClient({
			baseUrl: BASE,
			fetch: () => Promise.reject(failure),
		}) as unknown as Explaining;
		const outcome = await settle(client.explain(INPUT));
		expect("value" in outcome).toBe(false);
		expect(outcome.error).toBe(failure);
	});

	test("a call that never answers is the existing TIMEOUT, never a result", async () => {
		const client = createSharingClient({
			baseUrl: BASE,
			timeoutMs: 5,
			fetch: () => new Promise<Response>(() => {}),
		}) as unknown as Explaining;
		const outcome = await settle(client.explain(INPUT));
		expect(outcome.error).toBeInstanceOf(SharingHttpError);
		expect(outcome.error).toMatchObject({ status: 0, code: "TIMEOUT" });
	});

	test("a redirect is the existing UNEXPECTED_RESPONSE, never followed", async () => {
		const { client, seen } = clientWith(
			() => new Response(null, { status: 307, headers: { location: "https://other.test/" } }),
		);
		const error = await expectRejected(client.explain(INPUT), 307, "redirect");
		expect(error.code).toBe("UNEXPECTED_RESPONSE");
		expect(seen).toHaveLength(1);
	});

	test("hidden library codes are never returned, whatever the server sends", async () => {
		const statuses = [200, 400, 404, 429, 500, 503];
		const bodies = [
			'{"ok":false,"code":"TARGET_UNAVAILABLE"}',
			'{"ok":false,"code":"INSPECTION_DISABLED"}',
			'{"error":{"code":"TARGET_UNAVAILABLE","message":"Not found or denied"}}',
			'{"error":{"code":"INSPECTION_DISABLED","message":"Not found or denied"}}',
			'{"error":{"code":"TARGET_UNAVAILABLE","message":"Target unavailable"}}',
			'{"error":{"code":"INSPECTION_DISABLED","message":"Inspection disabled"}}',
		];
		for (const status of statuses) {
			for (const body of bodies) {
				const outcome = await settle(answering(status, body).explain(INPUT));
				const text = JSON.stringify(outcome.value ?? null);
				for (const hidden of HIDDEN_CODES) expect(text).not.toContain(hidden);
				if (outcome.error !== undefined) {
					expect(outcome.error).toBeInstanceOf(SharingHttpError);
					expect(HIDDEN_CODES).not.toContain((outcome.error as SharingHttpError).code);
				}
			}
		}
	});
});

// =============================================================================================
// End to end through the real server handler and the real library.
// =============================================================================================

describe("end to end", () => {
	const CONTEXTS = new Map<string, TenantContext>([
		["owner", { tenantId: TENANT, actor: owner }],
		["viewer", { tenantId: TENANT, actor: viewer }],
	]);

	function over(sharing: unknown, actor = "owner"): Explaining {
		const handler = createSharingHandler({
			sharing: sharing as ReturnType<typeof lab>["sharing"],
			basePath: "/api/sharing",
			getContext: (request) => CONTEXTS.get(request.headers.get("x-test-actor") ?? ""),
			onInternalError: () => {},
		});
		return createSharingClient({
			baseUrl: BASE,
			headers: { "x-test-actor": actor },
			fetch: (input, init) => handler(new Request(input, init)),
		}) as unknown as Explaining;
	}

	test("an authorized inspector receives the audited explanation", async () => {
		const enabled = lab();
		const result = (await over(enabled.sharing).explain(INPUT)) as {
			ok: unknown;
			code: unknown;
			explanation: { inspectionId: unknown; target: unknown; resource: unknown; action: unknown };
		};
		expect(result.ok).toBe(true);
		expect(result.code).toBe("EXPLAINED");
		expect(Object.keys(result).sort()).toEqual(["code", "explanation", "ok"]);
		expect(enabled.audits).toHaveLength(1);
		expect(result.explanation.inspectionId).toBe(enabled.audits[0]?.inspectionId);
		expect(result.explanation.target).toEqual(viewer);
		expect(result.explanation.resource).toEqual(project);
		expect(result.explanation.action).toBe("read");
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	test("every failure arrives as its narrowed result", async () => {
		expect(await over(lab({ inspection: false }).sharing).explain(INPUT)).toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(await over(lab().sharing, "viewer").explain(INPUT)).toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(
			await over(lab().sharing).explain({ resource: project, action: "read", subject: ghost }),
		).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		expect(await over(lab().sharing).explain({ resource: project, action: "delete" })).toEqual({
			ok: false,
			code: "INVALID_REQUEST",
		});
		expect(
			await over(lab({ limiter: async () => ({ allowed: false }) }).sharing).explain(INPUT),
		).toEqual({ ok: false, code: "RATE_LIMITED" });
		expect(
			await over(
				lab({
					append: async () => {
						throw new Error("audit down");
					},
				}).sharing,
			).explain(INPUT),
		).toEqual({ ok: false, code: "INSPECTION_UNAVAILABLE" });
	});

	test("an unauthenticated call is the existing 401 SharingHttpError", async () => {
		const error = await expectRejected(over(lab().sharing, "nobody").explain(INPUT), 401, "401");
		expect(error.code).toBe("UNAUTHENTICATED");
	});
});
