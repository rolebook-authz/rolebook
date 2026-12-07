import { expect, test } from "bun:test";
import { matchesSchema } from "@rolebook/http";
import { PolicyUnavailableError, type TenantContext } from "@rolebook/sharing";
import { createSharingCore, createResponseHeaders, isJsonContentType } from "../src/core.js";
import { createSharingHandler } from "../src/index.js";
import { createFixture, owner, project } from "./fixture.js";
import { handlerFor, jsonBody, operationUrl, post } from "./harness.js";

test("ROLEBOOK-101: a duplicate JSON key in a request body is a 400, never read last-wins", async () => {
	const fixture = createFixture();
	let called = 0;
	const wrapped = {
		...fixture.sharing,
		forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
			const tenant = fixture.sharing.forTenant(context);
			return {
				...tenant,
				authorize: async (input: Parameters<typeof tenant.authorize>[0]) => {
					called += 1;
					return tenant.authorize(input);
				},
			} as typeof tenant;
		},
	} as typeof fixture.sharing;
	const handler = handlerFor(fixture, { sharing: wrapped });
	for (const body of [
		`{"resource":${JSON.stringify(project)},"action":"read","action":"delete"}`,
		`{"resource":{"type":"project","id":"p1","id":"p2"},"action":"read"}`,
	]) {
		const response = await post(handler, "owner", "sharing.authorize", body);
		expect(response.status).toBe(400);
		expect(await jsonBody(response)).toEqual({
			error: { code: "INVALID_REQUEST", message: "Request body is not valid JSON" },
		});
	}
	expect(called).toBe(0);
	// The same body without the duplicate is answered.
	const response = await post(handler, "owner", "sharing.authorize", {
		resource: project,
		action: "read",
	});
	expect(response.status).toBe(200);
	expect(called).toBe(1);
});

test("ROLEBOOK-101: a null or incomplete getContext result is 401, never an empty tenant or actor", async () => {
	const fixture = createFixture();
	const valid = fixture.context(owner);
	const contexts: unknown[] = [
		null,
		{},
		[],
		"tenant_a",
		{ tenantId: valid.tenantId },
		{ actor: valid.actor },
		{ tenantId: "", actor: valid.actor },
		{ tenantId: 7, actor: valid.actor },
		{ tenantId: "x".repeat(129), actor: valid.actor },
		{ tenantId: valid.tenantId, actor: null },
		{ tenantId: valid.tenantId, actor: { type: "", id: "" } },
		{ tenantId: valid.tenantId, actor: { type: "user" } },
		{ tenantId: valid.tenantId, actor: { id: "owner" } },
		Object.create({ tenantId: valid.tenantId, actor: valid.actor }),
		Object.defineProperty({ actor: valid.actor }, "tenantId", { get: () => valid.tenantId }),
		new Proxy(
			{},
			{
				getOwnPropertyDescriptor() {
					throw new Error("trap");
				},
			},
		),
	];
	for (const context of contexts) {
		const seen: unknown[] = [];
		const handler = createSharingHandler({
			sharing: fixture.sharing,
			basePath: "/api/sharing",
			getContext: () => context as TenantContext,
			onInternalError: (error) => seen.push(error),
		});
		for (const operation of ["sharing.authorize", "sharing.explain"]) {
			const response = await handler(
				new Request(operationUrl(operation), {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ resource: project, action: "read" }),
				}),
			);
			expect(response.status).toBe(401);
			expect(await jsonBody(response)).toEqual({
				error: { code: "UNAUTHENTICATED", message: "No authenticated tenant context" },
			});
		}
		expect(seen).toEqual([]);
	}
	// Returning null directly matches SharingHandlerOptions.getContext without any cast.
	const nullHandler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => null,
	});
	expect(
		(
			await nullHandler(
				new Request(operationUrl("sharing.authorize"), {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ resource: project, action: "read" }),
				}),
			)
		).status,
	).toBe(401);
	// A complete context, including one with extra keys, is still answered.
	for (const context of [valid, { ...valid, session: "s1" }]) {
		const handler = createSharingHandler({
			sharing: fixture.sharing,
			basePath: "/api/sharing",
			getContext: () => context,
		});
		const response = await handler(
			new Request(operationUrl("sharing.authorize"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ resource: project, action: "read" }),
			}),
		);
		expect(response.status).toBe(200);
		expect(await jsonBody(response)).toEqual({ allowed: true, code: "ALLOWED" });
	}
});

test("ROLEBOOK-101: the core refuses an incomplete context its host passes with the same 401", async () => {
	const fixture = createFixture();
	const core = createSharingCore({ sharing: fixture.sharing });
	const request = () =>
		new Request(operationUrl("sharing.authorize"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ resource: project, action: "read" }),
		});
	const refused = await core.run({
		operation: "sharing.authorize",
		request: request(),
		context: { tenantId: "", actor: { type: "", id: "" } },
		headers: createResponseHeaders(),
	});
	expect(refused.status).toBe(401);
	const answered = await core.run({
		operation: "sharing.authorize",
		request: request(),
		context: fixture.context(owner),
		headers: createResponseHeaders(),
	});
	expect(answered.status).toBe(200);
});

test("ROLEBOOK-101: a policy-store outage is a typed 503 POLICY_UNAVAILABLE, not a reported 500", async () => {
	for (const reason of ["STORE_UNREACHABLE", "STALE", "POINTER_DIGEST_MISMATCH"] as const) {
		const fixture = createFixture();
		const seen: unknown[] = [];
		const wrapped = {
			...fixture.sharing,
			forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
				const tenant = fixture.sharing.forTenant(context);
				return {
					...tenant,
					authorize: async () => {
						throw new PolicyUnavailableError(reason);
					},
				} as typeof tenant;
			},
		} as typeof fixture.sharing;
		const handler = handlerFor(fixture, {
			sharing: wrapped,
			onInternalError: (error) => seen.push(error),
		});
		const response = await post(handler, "owner", "sharing.authorize", {
			resource: project,
			action: "read",
		});
		expect(response.status).toBe(503);
		const body = await jsonBody(response);
		// A fixed message and no reason: nothing about the store crosses the wire.
		expect(body).toEqual({ error: { code: "POLICY_UNAVAILABLE", message: "Policy unavailable" } });
		expect(matchesSchema("Error", body)).toBe(true);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(seen).toEqual([]);
	}
});

test("ROLEBOOK-101: a quoted utf-8 charset is JSON, matching the decision service", async () => {
	for (const value of [
		'application/json; charset="utf-8"',
		'application/json; charset="UTF-8"',
		'Application/JSON;charset="Utf-8"',
		"application/json; charset=utf-8",
		"application/json",
	])
		expect(isJsonContentType(value)).toBe(true);
	for (const value of [
		'application/json; charset="latin1"',
		'application/json; charset="utf-8',
		'application/json; charset=utf-8"',
		'application/json; charset="utf\\-8"',
		'application/json; charset=""',
		'text/plain; charset="utf-8"',
	])
		expect(isJsonContentType(value)).toBe(false);
	const handler = handlerFor(createFixture());
	const response = await post(
		handler,
		"owner",
		"sharing.authorize",
		{ resource: project, action: "read" },
		{ "content-type": 'application/json; charset="utf-8"' },
	);
	expect(response.status).toBe(200);
	expect(await jsonBody(response)).toEqual({ allowed: true, code: "ALLOWED" });
});

test("strict audit outages return an unreported 503", async () => {
	const { AuditUnavailableError } = await import("@rolebook/sharing");
	const fixture = createFixture();
	const reports: unknown[] = [];
	const handler = handlerFor(fixture, {
		sharing: {
			...fixture.sharing,
			forTenant(context) {
				return {
					...fixture.sharing.forTenant(context),
					authorize: async () => {
						throw new AuditUnavailableError();
					},
				};
			},
		},
		onInternalError: (e) => reports.push(e),
	});
	const response = await post(handler, "owner", "sharing.authorize", {
		resource: project,
		action: "read",
	});
	expect(response.status).toBe(503);
	expect(await jsonBody(response)).toEqual({
		error: { code: "AUDIT_UNAVAILABLE", message: "Decision audit unavailable" },
	});
	expect(reports).toEqual([]);
});
