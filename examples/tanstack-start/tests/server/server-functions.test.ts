/**
 * Server functions and the plain HTTP route, called directly. None of these requests goes through
 * the router, so nothing here depends on a route guard.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { SEEDED_DOCUMENT_ID } from "../../src/shared/document.ts";
import { type Browser, startApp, type TestApp } from "./harness.ts";

const input = { id: SEEDED_DOCUMENT_ID };

describe("direct calls", () => {
	let app: TestApp;
	let alice: Browser;
	let bob: Browser;
	let oscar: Browser;
	before(async () => {
		app = await startApp();
		[alice, bob, oscar] = await Promise.all([
			app.signIn("alice"),
			app.signIn("bob"),
			app.signIn("oscar"),
		]);
	});
	after(() => app.stop());

	it("reads a document for its owner, from the owner's organization", async () => {
		const mine = await alice.call("getDocument", { data: input });
		assert.equal(mine.result.document.title, "Acme launch plan");
		assert.equal(mine.response.headers.get("cache-control"), "no-store");
		const other = await oscar.call("getDocument", { data: input });
		assert.equal(other.result.document.title, "Globex launch plan");
	});

	it("answers a member without a role as if the document did not exist", async () => {
		for (const id of [SEEDED_DOCUMENT_ID, "no-such-plan", "", 7, null]) {
			const { result, response } = await bob.call("getDocument", { data: { id } });
			assert.deepEqual(result, { status: "not_found" });
			assert.doesNotMatch(await response.text(), /Acme|Lisbon/);
		}
		assert.deepEqual((await bob.call("getPeople", { data: input })).result, {
			status: "not_found",
		});
	});

	it("refuses a caller without a session", async () => {
		const refused = { status: "refused", reason: "unauthenticated" };
		const stranger = app.browser();
		assert.deepEqual((await stranger.call("getDocument", { data: input })).result, refused);
		assert.deepEqual((await stranger.call("getPeople", { data: input })).result, refused);
		assert.equal((await stranger.call("getViewer")).result, null);
		const data = { organizationId: app.seeded.organizations.acme };
		assert.equal((await stranger.call("selectOrganization", { data })).result, false);
	});

	it("lists people only for someone who may share the document", async () => {
		const { result } = await alice.call("getPeople", { data: input });
		assert.deepEqual(
			result.people.map(({ name }: { name: string }) => name),
			["Alice", "Bob"],
		);
	});

	it("does not take an identity or a tenant from sendContext", async () => {
		const { people, organizations } = app.seeded;
		const tenant = { tenantId: organizations.acme, actor: { type: "user", id: people.alice } };
		const context = {
			admission: { admitted: true, tenant },
			tenant,
			session: { user: tenant.actor },
		};
		const forged = (browser: Browser) => browser.call("getDocument", { data: input, context });
		assert.deepEqual((await forged(bob)).result, { status: "not_found" });
		assert.equal((await forged(app.browser())).result.reason, "unauthenticated");
		assert.equal((await forged(oscar)).result.document.title, "Globex launch plan");
		// Extra input keys change nothing either.
		const data = { ...input, tenantId: organizations.acme, actor: tenant.actor };
		assert.deepEqual((await bob.call("getDocument", { data })).result, { status: "not_found" });
	});

	it("rejects server-function requests from another site", async () => {
		for (const headers of [
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-site" },
			{ "sec-fetch-site": "", origin: "https://evil.example" },
		])
			for (const name of ["getDocument", "signOut"] as const) {
				const browser = alice.copy();
				await assert.rejects(browser.call(name, { data: input, headers }), /Forbidden/);
			}
		assert.equal((await alice.call("getViewer")).result.name, "Alice", "Alice is still signed in");
	});

	it("refuses a view made for another scope", async () => {
		const headers = { "x-rolebook-tenant": app.seeded.organizations.globex };
		const { result } = await alice.call("getDocument", { data: input, headers });
		assert.deepEqual(result, { status: "refused", reason: "stale_scope" });
	});

	it("serves the HTTP route with a thrown Response for every refusal", async () => {
		const path = `/api/documents/${SEEDED_DOCUMENT_ID}`;
		const answer = async (browser: Browser, headers: Record<string, string> = {}) => {
			const response = await browser.fetch(path, { headers });
			assert.equal(response.headers.get("cache-control"), "no-store");
			assert.match(response.headers.get("content-type") ?? "", /application\/json/);
			return { status: response.status, body: await response.json() };
		};
		assert.equal((await answer(alice)).body.document.title, "Acme launch plan");
		assert.deepEqual(await answer(bob), { status: 404, body: { error: { code: "NOT_FOUND" } } });
		assert.deepEqual(await answer(app.browser()), {
			status: 401,
			body: { error: { code: "UNAUTHENTICATED" } },
		});
		assert.deepEqual(await answer(alice, { "x-rolebook-actor": app.seeded.people.bob }), {
			status: 409,
			body: { error: { code: "STALE_SCOPE" } },
		});
	});

	it("switches only to the caller's own organizations", async () => {
		const { organizations, people } = app.seeded;
		const browser = await app.signIn("alice");
		const select = (organizationId: string, headers = {}) =>
			browser.call("selectOrganization", { data: { organizationId }, headers });
		const title = async () =>
			(await browser.call("getDocument", { data: input })).result.document.title;

		assert.equal(
			(await select(organizations.globex, { "x-rolebook-actor": people.bob })).result,
			false,
		);
		assert.equal(await title(), "Acme launch plan");
		assert.equal((await select(organizations.globex)).result, true);
		assert.equal(await title(), "Globex launch plan");
		assert.equal(
			(await bob.call("selectOrganization", { data: { organizationId: organizations.globex } }))
				.result,
			false,
		);
		assert.equal((await bob.call("getViewer")).result.scope.tenant, organizations.acme);
	});

	it("clears the session cookie when a server function signs out", async () => {
		const browser = await app.signIn("alice");
		assert.equal(browser.cookieNames.length > 0, true);
		const before = browser.copy();
		const { response } = await browser.call("signOut");
		assert.match(response.headers.getSetCookie().join(), /session_token=;.*max-age=0/i);
		assert.deepEqual(browser.cookieNames, []);
		// The old cookie is worthless too: the session row is gone.
		assert.equal((await before.call("getViewer")).result, null);
	});

	it("offers no account or membership changes over HTTP", async () => {
		const members = () => app.database.prepare('SELECT * FROM "member" ORDER BY id').all();
		const unchanged = members();
		for (const path of [
			"sign-up/email",
			"organization/create",
			"organization/remove-member",
			"organization/invite-member",
			"organization/leave",
			"organization/set-active",
			"update-user",
		]) {
			const response = await alice.fetch(`/api/auth/${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			assert.equal(response.status, 404, path);
		}
		assert.deepEqual(members(), unchanged);
	});
});
