/** `/api/sharing/$` on the built server: methods, origins, authentication and refusals. */
import assert from "node:assert/strict";
import { get } from "node:http";
import { after, before, describe, it } from "node:test";
import { SEEDED_DOCUMENT_ID } from "../../src/shared/document.ts";
import { type Browser, startApp, type TestApp } from "./harness.ts";

const EXECUTE = "/api/sharing/v1/sharing.execute";
const FOREIGN = "https://evil.example";
const resource = { type: "document", id: SEEDED_DOCUMENT_ID };

describe("the Sharing route", () => {
	let app: TestApp;
	let alice: Browser;
	let bob: Browser;
	before(async () => {
		app = await startApp();
		[alice, bob] = await Promise.all([app.signIn("alice"), app.signIn("bob")]);
	});
	after(() => app.stop());

	const grant = (userId: string, idempotencyKey: string) => ({
		kind: "grantRole",
		resource,
		subject: { type: "user", id: userId },
		role: "viewer",
		idempotencyKey,
	});
	const refusedCode = async (response: Response) => (await response.json()).error.code;

	for (const method of ["GET", "PUT", "PATCH", "DELETE", "OPTIONS"])
		it(`answers ${method} on a known operation with 405`, async () => {
			const response = await alice.fetch(EXECUTE, { method });
			assert.equal(response.status, 405);
			assert.equal(response.headers.get("allow"), "POST");
			assert.equal(response.headers.get("cache-control"), "no-store");
			assert.equal(await refusedCode(response), "METHOD_NOT_ALLOWED");
		});

	it("answers HEAD like GET, without a body", async () => {
		const response = await alice.fetch(EXECUTE, { method: "HEAD" });
		assert.equal(response.status, 405);
		assert.equal(response.headers.get("allow"), "POST");
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.equal(await response.text(), "");
	});

	it("answers an unknown operation with 404 for every method", async () => {
		for (const method of ["GET", "POST"]) {
			const response = await alice.fetch("/api/sharing/v1/sharing.nothing", { method });
			assert.equal(response.status, 404);
			assert.equal(await refusedCode(response), "UNKNOWN_OPERATION");
		}
	});

	it("refuses a caller without a session, and writes nothing", async () => {
		const roles = app.roles();
		const response = await app.browser().execute(grant(app.seeded.people.bob, "anonymous-0001"));
		assert.equal(response.status, 401);
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.equal(await refusedCode(response), "UNAUTHENTICATED");
		assert.deepEqual(app.roles(), roles);
		assert.equal(app.stderr(), "", "an ordinary refusal is not an internal error");
	});

	it("refuses malformed bodies", async () => {
		const roles = app.roles();
		for (const body of ["", "{", "[]", "null"]) {
			const response = await alice.sharing("execute", body);
			assert.equal(response.status, 400, body);
			await response.arrayBuffer();
		}
		// JSON that is not a command reaches Sharing, which refuses it as data.
		const incomplete = { kind: "grantRole", resource };
		for (const body of [{}, { command: null }, { command: incomplete }]) {
			const response = await alice.sharing("execute", body);
			assert.equal(response.status, 200, JSON.stringify(body));
			assert.equal((await response.json()).ok, false);
		}
		const text = await alice.fetch(EXECUTE, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "{}",
		});
		assert.equal(text.status, 415);
		assert.deepEqual(app.roles(), roles);
	});

	it("answers a refused decision as data, and writes nothing", async () => {
		const roles = app.roles();
		const { people } = app.seeded;
		const decision = await (await bob.sharing("authorize", { resource, action: "read" })).json();
		assert.equal(decision.allowed, false);
		assert.equal(decision.code, "NOT_FOUND_OR_DENIED");

		// Bob has no role here, and Oscar is not in Alice's organization.
		const byBob = await (await bob.execute(grant(people.bob, "bob-himself-01"))).json();
		assert.equal(byBob.ok, false);
		const toOscar = await (await alice.execute(grant(people.oscar, "to-oscar-00001"))).json();
		assert.equal(toOscar.ok, false);
		const toNobody = await (await alice.execute(grant("nobody", "to-nobody-0001"))).json();
		assert.equal(toNobody.ok, false);
		assert.deepEqual(app.roles(), roles);
	});

	it("ignores a tenant named in the body, a header or the URL", async () => {
		const roles = app.roles();
		// Oscar is a member of Globex only, so this grant would work if the body chose the tenant.
		const inBody = await alice.sharing("execute", {
			command: grant(app.seeded.people.oscar, "cross-tenant-00"),
			tenantId: app.seeded.organizations.globex,
		});
		assert.equal((await inBody.json()).ok, false);
		const command = grant(app.seeded.people.bob, "cross-tenant-01");
		const oscar = await app.signIn("oscar");
		// Oscar owns a `launch-plan` too. In Oscar's organization Bob is not a member.
		const elsewhere = await oscar.fetch(`${EXECUTE}?tenantId=${app.seeded.organizations.acme}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-tenant-id": app.seeded.organizations.acme,
			},
			body: JSON.stringify({ command }),
		});
		assert.equal((await elsewhere.json()).ok, false);
		assert.deepEqual(app.roles(), roles);
	});

	it("refuses invitations, which this app cannot deliver", async () => {
		const response = await alice.execute({
			kind: "issueInvitation",
			resource,
			recipient: { type: "email", email: "someone@example.test" },
			role: "viewer",
			expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			idempotencyKey: "invitation-0001",
		});
		assert.deepEqual(await response.json(), { ok: false, code: "FORBIDDEN" });
		const stored = app.database.prepare("SELECT * FROM document_rolebook_invitation").all();
		assert.deepEqual(stored, []);
	});

	it("refuses another site's request before looking at the session", async () => {
		const roles = app.roles();
		const response = await alice.execute(grant(app.seeded.people.bob, "foreign-000001"), {
			origin: FOREIGN,
		});
		assert.equal(response.status, 403);
		assert.equal(await refusedCode(response), "CSRF");
		assert.equal(response.headers.get("access-control-allow-origin"), null);
		assert.deepEqual(app.roles(), roles);
	});

	it("answers only its own address, so a name pointed at 127.0.0.1 reaches nothing", async () => {
		const status = await new Promise<number | undefined>((resolve, reject) => {
			const headers = { host: "evil.example" };
			get(`${app.origin}/api/documents/${SEEDED_DOCUMENT_ID}`, { headers }, (response) => {
				response.resume();
				resolve(response.statusCode);
			}).once("error", reject);
		});
		assert.equal(status, 421);
	});

	it("refuses a view made for another actor or organization, and lets a matching one through", async () => {
		const roles = app.roles();
		const { people, organizations } = app.seeded;
		const read = { resource, action: "read" };
		for (const headers of [
			{ "x-rolebook-actor": people.bob },
			{ "x-rolebook-tenant": organizations.globex },
			{ "x-rolebook-actor": people.oscar, "x-rolebook-tenant": organizations.globex },
		]) {
			const response = await alice.execute(grant(people.bob, "stale-view-001"), headers);
			assert.equal(response.status, 401);
			await response.arrayBuffer();
		}
		assert.deepEqual(app.roles(), roles);
		const matching = { "x-rolebook-actor": people.alice, "x-rolebook-tenant": organizations.acme };
		const allowed = await (await alice.sharing("authorize", read, matching)).json();
		assert.equal(allowed.allowed, true);
		// Naming Alice and Acme does not make Bob Alice, or an anonymous caller anyone.
		assert.equal((await bob.sharing("authorize", read, matching)).status, 401);
		assert.equal((await app.browser().sharing("authorize", read, matching)).status, 401);
	});
});

describe("the Sharing route with a configured cross-origin client", () => {
	const PARTNER = "https://partner.example";
	let app: TestApp;
	before(async () => {
		app = await startApp({ corsOrigin: PARTNER });
	});
	after(() => app.stop());

	const preflight = (origin: string) =>
		app.browser().fetch(EXECUTE, {
			method: "OPTIONS",
			headers: { origin, "access-control-request-method": "POST" },
		});

	it("answers the configured origin's preflight", async () => {
		const response = await preflight(PARTNER);
		assert.equal(response.status, 204);
		assert.equal(response.headers.get("access-control-allow-origin"), PARTNER);
		assert.equal(response.headers.get("access-control-allow-methods"), "POST");
		assert.match(response.headers.get("vary") ?? "", /origin/i);
	});

	it("gives any other origin no permission", async () => {
		const response = await preflight(FOREIGN);
		assert.equal(response.status, 405);
		assert.equal(response.headers.get("allow"), "POST, OPTIONS");
		assert.equal(response.headers.get("access-control-allow-origin"), null);
	});

	it("still asks the configured origin for a session", async () => {
		const response = await app
			.browser()
			.sharing("authorize", { resource, action: "read" }, { origin: PARTNER });
		assert.equal(response.status, 401);
		assert.equal(response.headers.get("access-control-allow-origin"), PARTNER);
	});
});
