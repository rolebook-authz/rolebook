import { describe, expect, test } from "bun:test";
import { TENANT_ADMIN_OPERATIONS, TENANT_ADMIN_REFUSED_PREFIXES } from "@rolebook/http";
import {
	createTenantAdminHandler,
	type TenantAdminApprovals,
	type TenantAdminHandlerOptions,
} from "../src/index.js";
import { createFixture, owner, TENANT, viewer } from "./fixture.js";

const ORIGIN = "https://admin.example.test";

function request(operation: string, body: unknown = {}, init: RequestInit = {}): Request {
	return new Request(`${ORIGIN}/admin/v1/${operation}`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: ORIGIN },
		body: typeof body === "string" ? body : JSON.stringify(body),
		...init,
	});
}

class FakeApprovals implements TenantAdminApprovals {
	readonly calls: unknown[] = [];
	async list(query?: unknown) {
		this.calls.push(["list", query]);
		return [{ id: "a1", status: "pending" }];
	}
	async approve(input: unknown) {
		this.calls.push(["approve", input]);
		return { id: "a1", status: "approved" };
	}
	async reject(input: unknown) {
		this.calls.push(["reject", input]);
		return { id: "a1", status: "rejected" };
	}
	async cancel(input: unknown) {
		this.calls.push(["cancel", input]);
		const error = new Error("only the requester") as Error & { code: string };
		error.name = "GuardrailsError";
		error.code = "NOT_THE_REQUESTER";
		throw error;
	}
}

function handler(overrides: Partial<TenantAdminHandlerOptions> = {}) {
	const fixture = createFixture();
	const approvals = new FakeApprovals();
	const handle = createTenantAdminHandler({
		sharing: fixture.sharing,
		basePath: "/admin",
		allowedOrigins: [ORIGIN],
		authorizeAdministration: () => ({ tenantId: TENANT, actor: owner }),
		approvals: () => approvals,
		onInternalError: () => {},
		...overrides,
	});
	return { handle, approvals, fixture };
}

describe("tenant-admin sub-router admission", () => {
	test("requires authorizeAdministration at construction", () => {
		const fixture = createFixture();
		expect(() =>
			createTenantAdminHandler({
				sharing: fixture.sharing,
			} as unknown as TenantAdminHandlerOptions),
		).toThrow(TypeError);
		expect(() =>
			createTenantAdminHandler({
				sharing: fixture.sharing,
				authorizeAdministration: true as never,
			}),
		).toThrow(TypeError);
	});

	for (const [label, answer] of [
		["false", () => false],
		["null", () => null],
		["undefined", () => undefined],
		[
			"a throw",
			() => {
				throw new Error("session store down");
			},
		],
		["a rejection", () => Promise.reject(new Error("down"))],
		["an incomplete context", () => ({ tenantId: TENANT })],
	] as const) {
		test(`refuses with 403 before reading the body when the hook answers ${label}`, async () => {
			const { handle } = handler({ authorizeAdministration: answer as never });
			for (const operation of TENANT_ADMIN_OPERATIONS) {
				const response = await handle(request(operation, "{not json"));
				expect(response.status).toBe(403);
				expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
					"FORBIDDEN",
				);
			}
		});
	}

	test("never takes the tenant or actor from the body", async () => {
		const { handle } = handler();
		const response = await handle(
			request("access.forPerson", {
				tenantId: "tenant_b",
				subject: viewer,
				type: "project",
				limit: 10,
			}),
		);
		expect(response.status).toBe(400);
	});
});

describe("tenant-admin sub-router surface", () => {
	test("serves exactly the closed operation table and no operator surface", async () => {
		expect(([...TENANT_ADMIN_OPERATIONS] as string[]).sort()).toEqual(
			[
				"access.explain",
				"access.forPerson",
				"governance.apply",
				"governance.approve",
				"governance.cancel",
				"governance.listRequests",
				"governance.reject",
				"guardrails.approvals.approve",
				"guardrails.approvals.cancel",
				"guardrails.approvals.list",
				"guardrails.approvals.reject",
			].sort(),
		);
		for (const operation of TENANT_ADMIN_OPERATIONS)
			for (const prefix of TENANT_ADMIN_REFUSED_PREFIXES)
				expect(operation.startsWith(prefix)).toBe(false);
		const { handle } = handler();
		for (const operation of [
			"policies.saveDraft",
			"policies.publish",
			"policies.previewImpact",
			"policies.previewCustomRoles",
			"customRoles.list",
			"customRoles.define",
			"customRoles.set",
			"customRoles.remove",
			"customRoles.preview",
			"customRoles.usage",
			"guardrails.activate",
			"guardrails.approvals.request",
			"sharing.execute",
		]) {
			const response = await handle(request(operation));
			expect(response.status).toBe(404);
		}
	});

	test("guardrails.approvals list, approve, reject and cancel reach the tenant's queue", async () => {
		const { handle, approvals } = handler({
			approvalPrincipals: () => [{ type: "team", id: "ops" }],
		});
		const listed = await handle(request("guardrails.approvals.list", { status: "pending" }));
		expect(listed.status).toBe(200);
		expect(await listed.json()).toEqual({ items: [{ id: "a1", status: "pending" }] });
		const approved = await handle(
			request("guardrails.approvals.approve", { requestId: "a1", comment: "ok" }),
		);
		expect(await approved.json()).toEqual({ request: { id: "a1", status: "approved" } });
		const rejected = await handle(request("guardrails.approvals.reject", { requestId: "a1" }));
		expect(rejected.status).toBe(200);
		const cancelled = await handle(request("guardrails.approvals.cancel", { requestId: "a1" }));
		expect(cancelled.status).toBe(409);
		expect(((await cancelled.json()) as { error: { code: string } }).error.code).toBe(
			"NOT_THE_REQUESTER",
		);
		expect(approvals.calls[1]).toEqual([
			"approve",
			{
				requestId: "a1",
				comment: "ok",
				actor: { subject: owner, principals: [{ type: "team", id: "ops" }] },
			},
		]);
		const missing = await handle(request("guardrails.approvals.approve", {}));
		expect(missing.status).toBe(400);
	});

	test("guardrails.approvals.list refuses a malformed filter with 400 before the queue", async () => {
		const { handle, approvals } = handler();
		for (const body of [
			{ status: "open" },
			{ status: 1 },
			{ subject: "user:alice" },
			{ subject: { type: "user" } },
			{ subject: { type: "user", id: "a", extra: true } },
			{ subject: { type: "", id: "a" } },
			{ policyId: 7 },
			{ policyId: "" },
			{ limit: 0 },
			{ limit: 101 },
			{ limit: 1.5 },
			{ limit: "10" },
		]) {
			const response = await handle(request("guardrails.approvals.list", body));
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
		}
		expect(approvals.calls).toEqual([]);
		const listed = await handle(
			request("guardrails.approvals.list", {
				status: "approved",
				subject: { type: "user", id: "alice" },
				policyId: "p1",
				limit: 100,
			}),
		);
		expect(listed.status).toBe(200);
		expect(approvals.calls).toEqual([
			[
				"list",
				{ status: "approved", subject: { type: "user", id: "alice" }, policyId: "p1", limit: 100 },
			],
		]);
	});

	test("guardrails.approvals answer 404 without a queue", async () => {
		const { handle } = handler({ approvals: () => undefined });
		expect((await handle(request("guardrails.approvals.list"))).status).toBe(404);
	});

	test("governance.* answer 404 on an instance without governance", async () => {
		const { handle } = handler();
		expect((await handle(request("governance.listRequests"))).status).toBe(404);
		expect((await handle(request("governance.approve", { requestId: "r1" }))).status).toBe(404);
	});

	test("access.forPerson lists the subject's access for the admitted actor", async () => {
		const { handle } = handler();
		const response = await handle(
			request("access.forPerson", { subject: viewer, type: "project", limit: 10 }),
		);
		expect(response.status).toBe(200);
		const page = (await response.json()) as {
			subject: unknown;
			items: { resource: { id: string }; reasons: unknown[] }[];
			exhausted: boolean;
		};
		expect(page.subject).toEqual(viewer);
		expect(page.items.map((item) => item.resource.id)).toEqual(["project_1"]);
		expect(page.items[0]?.reasons).toEqual([{ kind: "member", role: "viewer" }]);
		const viewerAdmin = handler({
			authorizeAdministration: () => ({ tenantId: TENANT, actor: viewer }),
		});
		const denied = await viewerAdmin.handle(
			request("access.forPerson", { subject: owner, type: "project", limit: 10 }),
		);
		expect(((await denied.json()) as { items: unknown[] }).items).toEqual([]);
		const tampered = await handle(
			request("access.forPerson", {
				subject: viewer,
				type: "project",
				limit: 10,
				cursor: "x".repeat(20),
			}),
		);
		expect(tampered.status).toBe(400);
	});

	test("access.explain is the private 404 without inspection", async () => {
		const { handle } = handler();
		const response = await handle(
			request("access.explain", { resource: { type: "project", id: "project_1" }, action: "read" }),
		);
		expect(response.status).toBe(404);
	});

	test("refuses GET, cross-site origins and non-JSON bodies before admission", async () => {
		let admitted = 0;
		const { handle } = handler({
			authorizeAdministration: () => {
				admitted += 1;
				return { tenantId: TENANT, actor: owner };
			},
		});
		expect(
			(await handle(request("access.forPerson", undefined, { method: "GET", body: null }))).status,
		).toBe(405);
		const crossSite = new Request(`${ORIGIN}/admin/v1/access.forPerson`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: "https://evil.example" },
			body: "{}",
		});
		expect((await handle(crossSite)).status).toBe(403);
		const text = new Request(`${ORIGIN}/admin/v1/access.forPerson`, {
			method: "POST",
			headers: { "content-type": "text/plain", origin: ORIGIN },
			body: "{}",
		});
		expect((await handle(text)).status).toBe(415);
		expect(admitted).toBe(0);
	});
});

describe("tenant-admin governance routes", () => {
	test("route to the admitted tenant's governed sharing and map cursor errors", async () => {
		const calls: unknown[] = [];
		const { InvalidCursorError } = await import("@rolebook/sharing");
		const governance = {
			listRequests: async (query: { cursor?: string }) => {
				calls.push(["listRequests", query]);
				if (query.cursor === "bad") throw new InvalidCursorError("bad");
				return { status: "OK", items: [], nextCursor: null, exhausted: true };
			},
			approve: async (id: string) => {
				calls.push(["approve", id]);
				return { status: "APPROVED" };
			},
			reject: async (id: string) => {
				calls.push(["reject", id]);
				return { status: "REJECTED" };
			},
			cancel: async (id: string) => {
				calls.push(["cancel", id]);
				return { status: "CANCELLED" };
			},
			apply: async (id: string) => {
				calls.push(["apply", id]);
				return { status: "UNAVAILABLE" };
			},
		};
		const contexts: unknown[] = [];
		const sharing = {
			forTenant: (context: unknown) => {
				contexts.push(context);
				return { governance };
			},
		};
		const handle = createTenantAdminHandler({
			sharing: sharing as never,
			basePath: "/admin",
			allowedOrigins: [ORIGIN],
			authorizeAdministration: () => ({ tenantId: TENANT, actor: owner }),
		});
		const listed = await handle(request("governance.listRequests", { limit: 5 }));
		expect(await listed.json()).toEqual({
			status: "OK",
			items: [],
			nextCursor: null,
			exhausted: true,
		});
		for (const [operation, status] of [
			["governance.approve", "APPROVED"],
			["governance.reject", "REJECTED"],
			["governance.cancel", "CANCELLED"],
			["governance.apply", "UNAVAILABLE"],
		] as const) {
			const response = await handle(request(operation, { requestId: "r1" }));
			expect(await response.json()).toEqual({ status });
		}
		expect((await handle(request("governance.listRequests", { cursor: "bad" }))).status).toBe(400);
		expect((await handle(request("governance.approve", { requestId: "" }))).status).toBe(400);
		expect(
			contexts.every(
				(context) => JSON.stringify(context) === JSON.stringify({ tenantId: TENANT, actor: owner }),
			),
		).toBe(true);
		expect(calls.slice(1, 5)).toEqual([
			["approve", "r1"],
			["reject", "r1"],
			["cancel", "r1"],
			["apply", "r1"],
		]);
	});
});

describe("tenant-admin edge cases", () => {
	test("refuses an allowed origin that is not a serialized origin", () => {
		const fixture = createFixture();
		expect(() =>
			createTenantAdminHandler({
				sharing: fixture.sharing,
				allowedOrigins: ["not a url"],
				authorizeAdministration: () => ({ tenantId: TENANT, actor: owner }),
			}),
		).toThrow(TypeError);
	});

	test("a body that is not a JSON object is a 400", async () => {
		const { handle } = handler();
		const response = await handle(request("access.forPerson", "[1]"));
		expect(response.status).toBe(400);
	});

	test("access.explain answers through inspection when it is enabled", async () => {
		const fixture = createFixture({
			inspection: {
				limiter: { acquire: async () => ({ allowed: true as const, release: () => {} }) },
				audit: { append: async () => {} },
			},
		});
		const handle = createTenantAdminHandler({
			sharing: fixture.sharing,
			basePath: "/admin",
			allowedOrigins: [ORIGIN],
			authorizeAdministration: () => ({ tenantId: TENANT, actor: owner }),
		});
		const explained = await handle(
			request("access.explain", {
				resource: { type: "project", id: "project_1" },
				action: "read",
				subject: viewer,
			}),
		);
		expect(explained.status).toBe(200);
		const invalid = await handle(request("access.explain", { resource: "x", extra: true }));
		expect(invalid.status).toBe(400);
		const unreadable = await handle(request("access.explain", "{not json"));
		expect(unreadable.status).toBe(400);
	});

	test("an unexpected failure is a 500 reported to onInternalError", async () => {
		const reported: unknown[] = [];
		const failure = new Error("store down");
		const handle = createTenantAdminHandler({
			sharing: {
				forTenant: () => {
					throw failure;
				},
			} as never,
			basePath: "/admin",
			allowedOrigins: [ORIGIN],
			authorizeAdministration: () => ({ tenantId: TENANT, actor: owner }),
			onInternalError: (error) => reported.push(error),
		});
		const response = await handle(
			request("access.forPerson", { subject: viewer, type: "project", limit: 10 }),
		);
		expect(response.status).toBe(500);
		expect(reported).toEqual([failure]);
	});

	test("a TypeError from a backend, or from serializing a committed result, is a reported 500", async () => {
		let committed = 0;
		const failures: Record<string, () => Promise<unknown>> = {
			// Port 9 (discard) refuses the connection: `fetch` rejects with a TypeError.
			"a failed fetch": () => fetch("http://127.0.0.1:9/", { method: "POST" }),
			"a thrown TypeError": () => Promise.reject(new TypeError("undefined is not a function")),
			"a BigInt after commit": async () => {
				committed += 1;
				return { id: "a1", status: "approved", version: 1n };
			},
		};
		for (const [label, approve] of Object.entries(failures)) {
			const reported: unknown[] = [];
			const { handle } = handler({
				approvals: () => ({ list: approve, approve, reject: approve, cancel: approve }) as never,
				onInternalError: (error) => reported.push(error),
			});
			for (const operation of ["approve", "reject", "cancel"]) {
				const response = await handle(
					request(`guardrails.approvals.${operation}`, { requestId: "a1" }),
				);
				expect([label, response.status]).toEqual([label, 500]);
				expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
					"INTERNAL",
				);
			}
			expect([label, reported.length]).toEqual([label, 3]);
		}
		expect(committed).toBe(3);
	});

	test("governance.listRequests refuses a malformed query with 400 before Sharing sees it", async () => {
		const queries: unknown[] = [];
		const reported: unknown[] = [];
		const failure = new TypeError("fetch failed");
		const handle = createTenantAdminHandler({
			sharing: {
				forTenant: () => ({
					governance: {
						listRequests: async (query: unknown) => {
							queries.push(query);
							throw failure;
						},
					},
				}),
			} as never,
			basePath: "/admin",
			allowedOrigins: [ORIGIN],
			authorizeAdministration: () => ({ tenantId: TENANT, actor: owner }),
			onInternalError: (error) => reported.push(error),
		});
		for (const body of [
			{ cursor: 1 },
			{ limit: 0 },
			{ limit: 101 },
			{ limit: 1.5 },
			{ limit: "10" },
			{ status: [] },
			{ status: "PENDING" },
			{ status: ["pending"] },
			{ resource: null },
			{ resource: { type: "project" } },
			{ resource: { type: "project", id: "x".repeat(129) } },
		]) {
			const response = await handle(request("governance.listRequests", body));
			expect([body, response.status]).toEqual([body, 400]);
		}
		expect(queries).toEqual([]);
		expect(reported).toEqual([]);
		const valid = {
			cursor: "c",
			limit: 100,
			status: ["PENDING", "APPLIED"],
			resource: { type: "project", id: "p1" },
		};
		expect((await handle(request("governance.listRequests", valid))).status).toBe(500);
		expect(queries).toEqual([valid]);
		expect(reported).toEqual([failure]);
	});
});
