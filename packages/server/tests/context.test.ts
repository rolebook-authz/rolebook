import { expect, test } from "bun:test";
import { createSharingHandler } from "../src/index.js";
import { createFixture, outsider, owner, project, project2, viewer } from "./fixture.js";
import { handlerFor, jsonBody, operationUrl, post } from "./harness.js";

test("tenant and actor come only from getContext", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const denied = await jsonBody(
		await post(handler, "outsider", "sharing.authorize", {
			resource: project,
			action: "read",
			tenantId: "tenant_a",
			actor: owner,
		}),
	);
	expect(denied).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	const allowed = await jsonBody(
		await post(handler, "owner", "sharing.authorize", {
			resource: project,
			action: "read",
			tenantId: "tenant_b",
		}),
	);
	expect(allowed).toEqual({ allowed: true, code: "ALLOWED" });
	const executed = await jsonBody(
		await post(handler, "owner", "sharing.execute", {
			actor: outsider,
			command: {
				kind: "grantRole",
				resource: project2,
				subject: viewer,
				role: "viewer",
				idempotencyKey: "context-grant",
			},
		}),
	);
	expect(executed).toMatchObject({ ok: true, code: "APPLIED" });
});

test("getContext sees an unread body and its failures are status codes", async () => {
	const fixture = createFixture();
	let bodyUsed = true;
	const missing = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: (request) => {
			bodyUsed = request.bodyUsed;
			return undefined;
		},
	});
	const unauthenticated = await missing(
		new Request(operationUrl("sharing.authorize"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ resource: project, action: "read" }),
		}),
	);
	expect(bodyUsed).toBe(false);
	expect(unauthenticated.status).toBe(401);
	expect(await jsonBody(unauthenticated)).toEqual({
		error: { code: "UNAUTHENTICATED", message: "No authenticated tenant context" },
	});

	const thrown = new Error("session down");
	const seen: unknown[] = [];
	const failing = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => {
			throw thrown;
		},
		onInternalError: (error) => {
			seen.push(error);
		},
	});
	const internal = await failing(
		new Request(operationUrl("sharing.authorize"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		}),
	);
	expect(internal.status).toBe(500);
	expect(seen).toEqual([thrown]);
	expect(await jsonBody(internal)).toEqual({
		error: { code: "INTERNAL", message: "Internal error" },
	});
});
