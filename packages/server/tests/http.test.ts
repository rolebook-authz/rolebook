import { expect, spyOn, test } from "bun:test";
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	HierarchyUnavailableError,
	InvalidCandidatePageError,
} from "@rolebook/sharing";
import { createSharingHandler } from "../src/index.js";
import { createFixture, invitee, owner, project, project2 } from "./fixture.js";
import { handlerFor, jsonBody, operationUrl, post } from "./harness.js";

function expectCommon(response: Response): void {
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(response.headers.get("x-content-type-options")).toBe("nosniff");
	expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
}

async function raw(
	handler: (request: Request) => Promise<Response>,
	url: string,
	init: RequestInit,
): Promise<Response> {
	return handler(new Request(url, init));
}

test("unknown paths are 404 and the wrong method is 405", async () => {
	const handler = handlerFor(createFixture());
	for (const path of [
		"/api/sharing/v1/sharing.nope",
		"/api/sharing/sharing.authorize",
		"/api/sharing/v1/sharing.authorize/",
		"/other/v1/sharing.authorize",
	]) {
		const response = await raw(handler, `http://app.test${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-test-actor": "owner" },
			body: "{}",
		});
		expect(response.status).toBe(404);
		expect(await jsonBody(response)).toEqual({
			error: { code: "UNKNOWN_OPERATION", message: "Unknown operation" },
		});
		expectCommon(response);
	}
	for (const method of ["GET", "PUT"]) {
		const response = await raw(handler, operationUrl("sharing.authorize"), {
			method,
			headers: { "content-type": "application/json" },
		});
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("POST");
		expect(await jsonBody(response)).toEqual({
			error: { code: "METHOD_NOT_ALLOWED", message: "Use POST" },
		});
	}
});

test("rejects a content type that is not JSON", async () => {
	const handler = handlerFor(createFixture());
	for (const contentType of [undefined, "text/plain", "application/json; charset=latin1"]) {
		const headers = new Headers({ "x-test-actor": "owner" });
		if (contentType !== undefined) headers.set("content-type", contentType);
		const response = await raw(handler, operationUrl("sharing.authorize"), {
			method: "POST",
			headers,
			body: "{}",
		});
		expect(response.status).toBe(415);
		expect(await jsonBody(response)).toEqual({
			error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must be application/json" },
		});
	}
	const utf8 = await raw(handler, operationUrl("sharing.authorize"), {
		method: "POST",
		headers: { "content-type": "Application/JSON; charset=UTF-8", "x-test-actor": "owner" },
		body: JSON.stringify({ resource: project, action: "read" }),
	});
	expect(utf8.status).toBe(200);
	const parameterized = await raw(handler, operationUrl("sharing.authorize"), {
		method: "POST",
		headers: { "content-type": "application/json; format=raw", "x-test-actor": "owner" },
		body: JSON.stringify({ resource: project, action: "read" }),
	});
	expect(parameterized.status).toBe(200);
});

test("enforces the body limit, UTF-8, and JSON object rules", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const tooBig = "x".repeat(70_000);
	const byLength = await raw(handler, operationUrl("sharing.authorize"), {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(tooBig.length),
			"x-test-actor": "owner",
		},
		body: tooBig,
	});
	expect(byLength.status).toBe(413);
	expect(await jsonBody(byLength)).toEqual({
		error: { code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds 65536 bytes" },
	});

	const chunk = new Uint8Array(10_000);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let index = 0; index < 7; index += 1) controller.enqueue(chunk);
			controller.close();
		},
	});
	const byStream = await raw(handler, operationUrl("sharing.authorize"), {
		method: "POST",
		headers: { "content-type": "application/json", "x-test-actor": "owner" },
		body: stream,
		duplex: "half",
	} as RequestInit);
	expect(byStream.status).toBe(413);

	const payload = JSON.stringify({ resource: project, action: "read" });
	const padded = payload + " ".repeat(65_536 - new TextEncoder().encode(payload).byteLength);
	expect(new TextEncoder().encode(padded).byteLength).toBe(65_536);
	const exact = await raw(handler, operationUrl("sharing.authorize"), {
		method: "POST",
		headers: { "content-type": "application/json", "x-test-actor": "owner" },
		body: padded,
	});
	expect(exact.status).toBe(200);

	const invalidUtf8 = await raw(handler, operationUrl("sharing.authorize"), {
		method: "POST",
		headers: { "content-type": "application/json", "x-test-actor": "owner" },
		body: Uint8Array.from([0xff, 0xfe]),
	});
	expect(invalidUtf8.status).toBe(400);
	expect(await jsonBody(invalidUtf8)).toEqual({
		error: { code: "INVALID_REQUEST", message: "Request body is not valid UTF-8" },
	});
	for (const body of ["", "{"]) {
		const response = await post(handler, "owner", "sharing.authorize", body);
		expect(response.status).toBe(400);
		expect(await jsonBody(response)).toEqual({
			error: { code: "INVALID_REQUEST", message: "Request body is not valid JSON" },
		});
	}
	const array = await post(handler, "owner", "sharing.authorize", "[]");
	expect(array.status).toBe(400);
	expect(await jsonBody(array)).toEqual({
		error: {
			code: "INVALID_REQUEST",
			message: "Request body must be a JSON object",
			issues: [{ path: "", message: "must be a JSON object" }],
		},
	});
});

test("maps core request errors and reports internal failures", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const cursor = await post(handler, "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
		cursor: "nope",
	});
	expect((await jsonBody(cursor)).error).toMatchObject({ code: "INVALID_CURSOR" });
	const limit = await post(handler, "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 0,
	});
	expect((await jsonBody(limit)).error).toMatchObject({ code: "INVALID_LIMIT" });
	const type = await post(handler, "owner", "sharing.listAccessible", {
		type: "folder",
		action: "read",
		limit: 1,
	});
	expect((await jsonBody(type)).error).toMatchObject({ code: "UNKNOWN_RESOURCE_TYPE" });
	const action = await post(handler, "owner", "sharing.listAccessible", {
		type: "project",
		action: "delete",
		limit: 1,
	});
	expect((await jsonBody(action)).error).toMatchObject({ code: "UNKNOWN_ACTION" });
	const auditLimit = await post(handler, "owner", "sharing.auditHistory", {
		resource: project,
		limit: 0,
	});
	expect((await jsonBody(auditLimit)).error).toMatchObject({ code: "INVALID_LIMIT" });
	const auditType = await post(handler, "owner", "sharing.auditHistory", {
		resource: { type: "folder", id: "folder_1" },
		limit: 1,
	});
	expect((await jsonBody(auditType)).error).toMatchObject({ code: "UNKNOWN_RESOURCE_TYPE" });
	for (const response of [cursor, limit, type, action, auditLimit, auditType])
		expect(response.status).toBe(400);

	const seen: unknown[] = [];
	// A listing reads candidates through its strict page session, so the malformed candidate page
	// is injected there: the session's own read answers `{}`.
	const run = fixture.adapter.runConsistentPage as NonNullable<
		typeof fixture.adapter.runConsistentPage
	>;
	fixture.adapter.runConsistentPage = ((input, operation) =>
		run.call(fixture.adapter, input, (page) =>
			operation({
				...page,
				listCandidates: (async () => ({})) as unknown as typeof page.listCandidates,
			}),
		)) as typeof run;
	const broken = handlerFor(fixture, {
		onInternalError: (error) => {
			seen.push(error);
		},
	});
	const internal = await post(broken, "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	expect(internal.status).toBe(500);
	expect(await jsonBody(internal)).toEqual({
		error: { code: "INTERNAL", message: "Internal error" },
	});
	expect(seen[0]).toBeInstanceOf(InvalidCandidatePageError);
	expectCommon(internal);

	const reported: unknown[] = [];
	const stub = createSharingHandler({
		sharing: {
			forTenant: () => ({
				listAccessible: () => {
					throw new AccessibleListingError("TOO_MANY_ASSIGNMENTS", "too many");
				},
			}),
		} as never,
		basePath: "/api/sharing",
		getContext: () => fixture.context(owner),
		onInternalError: (error) => {
			reported.push(error);
		},
	});
	const tooMany = await post(stub, "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	expect(tooMany.status).toBe(400);
	expect(await jsonBody(tooMany)).toEqual({
		error: { code: "TOO_MANY_ASSIGNMENTS", message: "too many" },
	});
	expect(reported).toHaveLength(1);
	expect(reported[0]).toBeInstanceOf(AccessibleListingError);

	const throwing = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => {
			throw new Error("boom");
		},
		onInternalError: () => {
			throw new Error("reporter");
		},
	});
	const still = await post(throwing, "owner", "sharing.authorize", {
		resource: project,
		action: "read",
	});
	expect(still.status).toBe(500);
	const rejecting = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => Promise.reject(new Error("boom")),
		onInternalError: () => Promise.reject(new Error("reporter")),
	});
	const rejected = await post(rejecting, "owner", "sharing.authorize", {
		resource: project,
		action: "read",
	});
	expect(rejected.status).toBe(500);
	await Promise.resolve();

	const spy = spyOn(console, "error").mockImplementation(() => {});
	const logged = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => {
			throw new Error("logged");
		},
	});
	expect((await post(logged, "owner", "sharing.authorize", "{}")).status).toBe(500);
	expect(spy).toHaveBeenCalled();
	spy.mockRestore();

	const ok = await post(handler, "owner", "sharing.authorize", {
		resource: project,
		action: "read",
	});
	expectCommon(ok);
	expectCommon(cursor);
	expectCommon(still);
});

test("rejects invalid handler options", () => {
	const fixture = createFixture();
	const valid = {
		sharing: fixture.sharing,
		getContext: () => fixture.context(owner),
	};
	expect(() => createSharingHandler({ ...valid, sharing: {} as never })).toThrow(
		"sharing must be a ResourceSharing",
	);
	expect(() => createSharingHandler({ ...valid, getContext: 1 as never })).toThrow(
		"getContext must be a function",
	);
	expect(() => createSharingHandler({ ...valid, basePath: "/api/" })).toThrow(
		'basePath must be "" or start with "/" and not end with "/"',
	);
	expect(() => createSharingHandler({ ...valid, maxBodyBytes: 0 })).toThrow(
		"maxBodyBytes must be an integer from 1 to 1048576",
	);
	expect(() =>
		createSharingHandler({ ...valid, allowedOrigins: ["https://app.example.com/path"] }),
	).toThrow("origins must be serialized origins such as https://app.example.com");
	expect(() => createSharingHandler({ ...valid, cors: { origins: ["not a url"] } })).toThrow(
		"origins must be serialized origins such as https://app.example.com",
	);
	expect(() =>
		createSharingHandler({
			...valid,
			cors: { origins: ["https://ui.example"], allowHeaders: ["Bad Header"] },
		}),
	).toThrow("allowHeaders must be header names");
	expect(() =>
		createSharingHandler({
			...valid,
			cors: { origins: ["https://ui.example"], maxAgeSeconds: -1 },
		}),
	).toThrow("maxAgeSeconds must be an integer from 0 to 86400");
	expect(() => createSharingHandler({ ...valid, onInternalError: 1 as never })).toThrow(
		"onInternalError must be a function",
	);
});

test("a strict listing that is unavailable is a typed 503 with an allowlisted reason, not an internal error", async () => {
	// ROLEBOOK-33: an expected refusal (here an adapter without the strict page capability) is
	// ACCESS_LISTING_UNAVAILABLE with its reason and a fixed message; onInternalError is not called.
	const fixture = createFixture();
	(fixture.adapter as { runConsistentPage?: unknown }).runConsistentPage = undefined;
	const seen: unknown[] = [];
	const handler = handlerFor(fixture, { onInternalError: (error) => seen.push(error) });
	const response = await post(handler, "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	expect(response.status).toBe(503);
	expect(await jsonBody(response)).toEqual({
		error: {
			code: "ACCESS_LISTING_UNAVAILABLE",
			message: "Access listing unavailable",
			reason: "capability_missing",
		},
	});
	expect(seen).toEqual([]);
	expectCommon(response);
});

test("the listing 503 is scoped to sharing.listAccessible: elsewhere the same refusal is a reported 500", async () => {
	// Only sharing.listAccessible declares the 503. A wrapped tenant that throws a listing refusal
	// from another operation is answered as an unexpected internal error, and reported.
	const fixture = createFixture();
	const refusal = new AccessListingUnavailableError("snapshot_unavailable");
	const wrapped = {
		...fixture.sharing,
		forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
			const tenant = fixture.sharing.forTenant(context);
			return {
				...tenant,
				authorize: async () => {
					throw refusal;
				},
			} as typeof tenant;
		},
	} as typeof fixture.sharing;
	const seen: unknown[] = [];
	const handler = handlerFor(fixture, {
		sharing: wrapped,
		onInternalError: (error) => seen.push(error),
	});
	const response = await post(handler, "owner", "sharing.authorize", {
		resource: project,
		action: "read",
	});
	expect(response.status).toBe(500);
	expect(await jsonBody(response)).toEqual({
		error: { code: "INTERNAL", message: "Internal error" },
	});
	expect(seen).toEqual([refusal]);
});

test("a listing refusal with a reason outside the wire allowlist is a reported 500", async () => {
	const fixture = createFixture();
	const refusal = new AccessListingUnavailableError(
		"not_a_wire_reason" as ConstructorParameters<typeof AccessListingUnavailableError>[0],
	);
	fixture.adapter.runConsistentPage = (async () => {
		throw refusal;
	}) as NonNullable<typeof fixture.adapter.runConsistentPage>;
	const seen: unknown[] = [];
	const handler = handlerFor(fixture, { onInternalError: (error) => seen.push(error) });
	const response = await post(handler, "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	expect(response.status).toBe(500);
	expect(await jsonBody(response)).toEqual({
		error: { code: "INTERNAL", message: "Internal error" },
	});
	expect(seen).toHaveLength(1);
	expect(seen[0]).toBeInstanceOf(AccessListingUnavailableError);
	expect((seen[0] as { readonly reason: unknown }).reason).toBe("not_a_wire_reason");
});

/** A handler whose tenant's `operation` throws `refusal`, so only the server reads it. */
function tenantThrows(
	operation: "authorize" | "listAccessible",
	refusal: unknown,
	seen: unknown[],
) {
	const fixture = createFixture();
	const wrapped = {
		...fixture.sharing,
		forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
			const tenant = fixture.sharing.forTenant(context);
			return {
				...tenant,
				[operation]: async () => {
					throw refusal;
				},
			} as typeof tenant;
		},
	} as typeof fixture.sharing;
	return handlerFor(fixture, { sharing: wrapped, onInternalError: (error) => seen.push(error) });
}

test("R6: tenant-level hierarchy unavailability is a typed 503 with an allowlisted reason on any operation", async () => {
	for (const [operation, body] of [
		["authorize", { resource: project, action: "read" }],
		["listAccessible", { type: "project", action: "read", limit: 1 }],
	] as const) {
		const seen: unknown[] = [];
		const handler = tenantThrows(operation, new HierarchyUnavailableError("quarantined"), seen);
		const response = await post(handler, "owner", `sharing.${operation}`, body);
		expect(response.status).toBe(503);
		expect(await jsonBody(response)).toEqual({
			error: {
				code: "HIERARCHY_UNAVAILABLE",
				message: "Hierarchy unavailable",
				reason: "quarantined",
			},
		});
		expect(seen).toEqual([]);
		expectCommon(response);
	}
	// A reason outside the wire allowlist is a reported 500; nothing it carries reaches the wire.
	const seen: unknown[] = [];
	const odd = new HierarchyUnavailableError(
		"not_a_wire_reason" as ConstructorParameters<typeof HierarchyUnavailableError>[0],
	);
	const response = await post(tenantThrows("authorize", odd, seen), "owner", "sharing.authorize", {
		resource: project,
		action: "read",
	});
	expect(response.status).toBe(500);
	expect(await jsonBody(response)).toEqual({
		error: { code: "INTERNAL", message: "Internal error" },
	});
	expect(seen).toEqual([odd]);
});

test("an adapter whose retries end on a serialization failure answers a retryable 503", async () => {
	const body = { resource: project, action: "read" };
	for (const code of ["40001", "40P01"]) {
		const driver = Object.assign(new Error("could not serialize tenant_a"), { code });
		for (const error of [driver, new Error("query failed", { cause: driver })]) {
			const seen: unknown[] = [];
			const handler = tenantThrows("authorize", error, seen);
			const response = await post(handler, "owner", "sharing.authorize", body);
			expect(response.status).toBe(503);
			expect(await jsonBody(response)).toEqual({
				error: {
					code: "HIERARCHY_UNAVAILABLE",
					message: "Hierarchy unavailable",
					reason: "serialization_conflict",
				},
			});
			expect(seen).toEqual([]);
			expectCommon(response);
		}
	}
	// A COMMIT whose outcome is unknown may have been applied: never presented as rolled back.
	const unknown = Object.assign(new Error("commit", { cause: { code: "40001" } }), {
		code: "COMMIT_OUTCOME_UNKNOWN",
	});
	const cyclic: Error & { cause?: unknown } = new Error("cyclic");
	cyclic.cause = cyclic;
	for (const error of [unknown, cyclic, Object.assign(new Error("dup"), { code: "23505" })]) {
		const seen: unknown[] = [];
		const handler = tenantThrows("authorize", error, seen);
		const response = await post(handler, "owner", "sharing.authorize", body);
		expect(response.status).toBe(500);
		expect(seen).toEqual([error]);
	}
});

test("sharing.inheritance/1: an inherited describeAccess answer is the unchanged 503 enrolled refusal, never a member list without its inherited members", async () => {
	const fixture = createFixture();
	let described = 0;
	const wrapped = {
		...fixture.sharing,
		forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
			const tenant = fixture.sharing.forTenant(context);
			return {
				...tenant,
				describeAccess: async (input: Parameters<typeof tenant.describeAccess>[0]) => {
					described += 1;
					const result = await tenant.describeAccess(input);
					if (!result.ok) throw new Error("fixture describe must succeed");
					return { ...result, access: { ...result.access, inherited: [] } };
				},
			} as typeof tenant;
		},
	} as typeof fixture.sharing;
	const seen: unknown[] = [];
	const response = await post(
		handlerFor(fixture, { sharing: wrapped, onInternalError: (error) => seen.push(error) }),
		"owner",
		"sharing.describeAccess",
		{ resource: project },
	);
	expect(described).toBe(1);
	expect(response.status).toBe(503);
	expect(await jsonBody(response)).toEqual({
		error: { code: "HIERARCHY_UNAVAILABLE", message: "Hierarchy unavailable", reason: "enrolled" },
	});
	expect(seen).toEqual([]);
	const inherited = await post(
		handlerFor(fixture, { sharing: wrapped }),
		"owner",
		"sharing.describeInheritedAccess",
		{ resource: project },
	);
	expect(inherited.status).toBe(200);
	expect(await jsonBody(inherited)).toMatchObject({
		ok: true,
		code: "DESCRIBED",
		access: { direct: { resource: project }, inherited: [] },
	});
	// A flat description (no inherited section) is served exactly as before.
	const flat = await post(handlerFor(createFixture()), "owner", "sharing.describeAccess", {
		resource: project,
	});
	expect(flat.status).toBe(200);
	expect(Object.keys(((await jsonBody(flat)) as { access: object }).access)).not.toContain(
		"inherited",
	);
});

test("sharing.describeAccessDetails carries direct roleUnavailable flags and inherited rows; the older operations omit the direct flags", async () => {
	const fixture = createFixture();
	const wrapped = {
		...fixture.sharing,
		forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
			const tenant = fixture.sharing.forTenant(context);
			return {
				...tenant,
				describeAccess: async (input: Parameters<typeof tenant.describeAccess>[0]) => {
					const result = await tenant.describeAccess(input);
					if (!result.ok) return result;
					const member = result.access.members[0];
					if (!member) throw new Error("fixture describe must include a member");
					return {
						...result,
						access: {
							...result.access,
							members: [{ ...member, role: "legacy", roleUnavailable: true as const }],
							invitations: [
								{
									id: "inv_1",
									recipient: { type: "email", email: "invitee@example.test" } as const,
									role: "legacy",
									roleUnavailable: true as const,
									expiresAt: new Date("2025-02-01T00:00:00.000Z"),
									createdAt: member.createdAt,
									createdBy: member.createdBy,
								},
							],
							inherited: [
								{
									from: { type: "folder", id: "folder_1" },
									depth: 1,
									subject: member.subject,
									role: "viewer",
								},
							],
						},
					};
				},
			} as typeof tenant;
		},
	} as typeof fixture.sharing;
	const handler = handlerFor(fixture, { sharing: wrapped });
	const details = await post(handler, "owner", "sharing.describeAccessDetails", {
		resource: project,
	});
	expect(details.status).toBe(200);
	const detailsBody = (await jsonBody(details)) as {
		access: {
			direct: {
				members: Record<string, unknown>[];
				invitations: Record<string, unknown>[];
			};
			inherited: Record<string, unknown>[];
		};
	};
	expect(detailsBody.access.direct.members[0]).toMatchObject({ roleUnavailable: true });
	expect(detailsBody.access.direct.invitations[0]).toMatchObject({ roleUnavailable: true });
	expect(detailsBody.access.inherited).toHaveLength(1);
	const inherited = await post(handler, "owner", "sharing.describeInheritedAccess", {
		resource: project,
	});
	expect(inherited.status).toBe(200);
	const inheritedBody = (await jsonBody(inherited)) as typeof detailsBody;
	expect(inheritedBody.access.direct.members[0]).not.toHaveProperty("roleUnavailable");
	expect(inheritedBody.access.direct.invitations[0]).not.toHaveProperty("roleUnavailable");
	expect(inheritedBody.access.inherited).toHaveLength(1);
	// A flat fixture answers details with an empty inherited list, and a stranger is denied.
	const flatDetails = await post(
		handlerFor(createFixture()),
		"owner",
		"sharing.describeAccessDetails",
		{ resource: project },
	);
	expect(flatDetails.status).toBe(200);
	expect(await jsonBody(flatDetails)).toMatchObject({
		ok: true,
		code: "DESCRIBED",
		access: { direct: { resource: project }, inherited: [] },
	});
	const denied = await post(
		handlerFor(createFixture()),
		"invitee",
		"sharing.describeAccessDetails",
		{ resource: project },
	);
	expect(denied.status).toBe(200);
	expect(await jsonBody(denied)).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
});

test("C0-1: execute through the REAL sharing path — a thrown adapter HierarchyUnavailableError is 503 with its exact reason, never a 200 result; an adapter-RETURNED hierarchy_unavailable stays a 200 domain result", async () => {
	const grant = {
		command: {
			kind: "grantRole",
			resource: project2,
			subject: invitee,
			role: "viewer",
			idempotencyKey: "c0-hue",
		},
	};
	const thrown = createFixture();
	let writes = 0;
	thrown.adapter.applyMutation = (async () => {
		writes += 1;
		throw new HierarchyUnavailableError("profile_mismatch");
	}) as typeof thrown.adapter.applyMutation;
	const seen: unknown[] = [];
	const response = await post(
		handlerFor(thrown, { onInternalError: (error) => seen.push(error) }),
		"owner",
		"sharing.execute",
		grant,
	);
	expect(response.status).toBe(503);
	expect(await jsonBody(response)).toEqual({
		error: {
			code: "HIERARCHY_UNAVAILABLE",
			message: "Hierarchy unavailable",
			reason: "profile_mismatch",
		},
	});
	expect(writes).toBe(1);
	expect(seen).toEqual([]);
	expectCommon(response);
	// An unknown thrown reason stays a reported 500 contract fault, never a mutation code.
	const odd = createFixture();
	const unknown = new HierarchyUnavailableError(
		"not_a_wire_reason" as ConstructorParameters<typeof HierarchyUnavailableError>[0],
	);
	odd.adapter.applyMutation = (async () => {
		throw unknown;
	}) as typeof odd.adapter.applyMutation;
	const oddSeen: unknown[] = [];
	const oddResponse = await post(
		handlerFor(odd, { onInternalError: (error) => oddSeen.push(error) }),
		"owner",
		"sharing.execute",
		grant,
	);
	expect(oddResponse.status).toBe(500);
	expect(oddSeen).toEqual([unknown]);
	// The adapter's RETURNED closed rejection is an ordinary 200 domain result.
	const returned = createFixture();
	returned.adapter.applyMutation = (async () => ({
		status: "invalid",
		reason: "hierarchy_unavailable",
	})) as typeof returned.adapter.applyMutation;
	const domain = await post(handlerFor(returned), "owner", "sharing.execute", grant);
	expect(domain.status).toBe(200);
	expect(await jsonBody(domain)).toEqual({ ok: false, code: "HIERARCHY_UNAVAILABLE" });
});

/** A handler whose tenant's listAccessible throws `refusal` directly, so only the server reads it. */
function listingThrows(refusal: unknown, seen: unknown[]) {
	const fixture = createFixture();
	const wrapped = {
		...fixture.sharing,
		forTenant(context: Parameters<typeof fixture.sharing.forTenant>[0]) {
			const tenant = fixture.sharing.forTenant(context);
			return {
				...tenant,
				listAccessible: async () => {
					throw refusal;
				},
			} as typeof tenant;
		},
	} as typeof fixture.sharing;
	return handlerFor(fixture, { sharing: wrapped, onInternalError: (error) => seen.push(error) });
}

test("the listing 503 reads the refusal's reason once: the value checked is the value sent", async () => {
	// A caller-built refusal whose reason getter answers an allowlisted reason first and anything
	// else afterwards. Reading it twice would check one value and send another.
	const refusal = new AccessListingUnavailableError("session_expired");
	let reads = 0;
	Object.defineProperty(refusal, "reason", {
		get() {
			reads += 1;
			return reads === 1 ? "session_expired" : "UNSAFE_REASON_SENTINEL";
		},
	});
	const seen: unknown[] = [];
	const response = await post(listingThrows(refusal, seen), "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	const text = await response.text();
	expect(response.status).toBe(503);
	expect(JSON.parse(text)).toEqual({
		error: {
			code: "ACCESS_LISTING_UNAVAILABLE",
			message: "Access listing unavailable",
			reason: "session_expired",
		},
	});
	expect(text).not.toContain("UNSAFE_REASON_SENTINEL");
	expect(reads).toBe(1);
	expect(seen).toEqual([]);
});

test("a listing refusal whose reason is an object coercing to a known name is a reported 500", async () => {
	const refusal = new AccessListingUnavailableError("session_expired");
	Object.defineProperty(refusal, "reason", {
		value: { toString: () => "session_expired", leaked: "UNSAFE_OBJECT_SENTINEL" },
	});
	const seen: unknown[] = [];
	const response = await post(listingThrows(refusal, seen), "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	const text = await response.text();
	expect(response.status).toBe(500);
	expect(text).not.toContain("UNSAFE_OBJECT_SENTINEL");
	expect(seen).toEqual([refusal]);
});

test("a listing refusal whose reason cannot be read is a reported 500", async () => {
	const refusal = new AccessListingUnavailableError("session_expired");
	Object.defineProperty(refusal, "reason", {
		get() {
			throw new Error("reason getter failed: secret-detail");
		},
	});
	const seen: unknown[] = [];
	const response = await post(listingThrows(refusal, seen), "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	const text = await response.text();
	expect(response.status).toBe(500);
	expect(JSON.parse(text)).toEqual({ error: { code: "INTERNAL", message: "Internal error" } });
	expect(text).not.toContain("secret-detail");
	expect(seen).toEqual([refusal]);
});

test("an unexpected error is still a reported 500 INTERNAL", async () => {
	const fixture = createFixture();
	const failure = new Error("storage exploded at db-7");
	fixture.adapter.runConsistentPage = (() => {
		throw failure;
	}) as NonNullable<typeof fixture.adapter.runConsistentPage>;
	const seen: unknown[] = [];
	const handler = handlerFor(fixture, { onInternalError: (error) => seen.push(error) });
	const response = await post(handler, "owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	expect(response.status).toBe(500);
	expect(await jsonBody(response)).toEqual({
		error: { code: "INTERNAL", message: "Internal error" },
	});
	expect(seen).toEqual([failure]);
});
