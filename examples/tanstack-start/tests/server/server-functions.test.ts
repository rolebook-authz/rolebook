/**
 * Server functions and the plain HTTP route, called directly. None of these requests goes through
 * the router, so nothing here depends on a route guard.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { SEEDED_DOCUMENT_ID } from "../../src/shared/document.ts";
import { type Browser, startApp, type TestApp } from "./harness.ts";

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
		const mine = await alice.call("getDocument", { data: app.view("alice", "acme") });
		assert.equal(mine.result.document.title, "Acme launch plan");
		assert.equal(mine.response.headers.get("cache-control"), "no-store");
		const other = await oscar.call("getDocument", { data: app.view("oscar", "globex") });
		assert.equal(other.result.document.title, "Globex launch plan");
	});

	it("keeps the expected actor and organization out of both read URLs", async () => {
		const browser = alice.copy((url, init) => {
			assert.equal(init.method, "POST");
			assert.equal(url.search, "");
			return fetch(url, init);
		});
		const data = app.view("alice", "acme");
		for (const name of ["getDocument", "getPeople"] as const) {
			const { result, response } = await browser.call(name, { data });
			assert.equal(result.status, "ok");
			assert.equal(response.headers.get("cache-control"), "no-store");
		}
	});

	it("answers a member without a role as if the document did not exist", async () => {
		const ids = [SEEDED_DOCUMENT_ID, "no-such-plan", "", 7, null, "a".repeat(129), "Launch_Plan"];
		for (const id of ids) {
			const { result, response } = await bob.call("getDocument", {
				data: app.view("bob", "acme", id),
			});
			assert.deepEqual(result, { status: "not_found" });
			assert.doesNotMatch(await response.text(), /Acme|Lisbon/);
		}
		for (const id of ids) {
			const { result } = await bob.call("getPeople", { data: app.view("bob", "acme", id) });
			assert.deepEqual(result, { status: "not_found" });
		}
		// Alice may share her own document, and gets the same answer for an ID that none can have.
		const data = app.view("alice", "acme", "a".repeat(129));
		assert.deepEqual((await alice.call("getPeople", { data })).result, { status: "not_found" });
	});

	it("refuses a caller without a session", async () => {
		const refused = { status: "refused", reason: "unauthenticated" };
		const stranger = app.browser();
		// Naming someone else's scope does not help.
		const input = app.view("alice", "acme");
		assert.deepEqual((await stranger.call("getDocument", { data: input })).result, refused);
		assert.deepEqual((await stranger.call("getPeople", { data: input })).result, refused);
		assert.equal((await stranger.call("getViewer")).result, null);
		const data = { organizationId: app.seeded.organizations.acme };
		assert.equal((await stranger.call("selectOrganization", { data })).result, false);
	});

	it("lists people only for someone who may share the document", async () => {
		const { result } = await alice.call("getPeople", { data: app.view("alice", "acme") });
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
		const forged = (browser: Browser, data: unknown) =>
			browser.call("getDocument", { data, context });
		const input = app.view("bob", "acme");
		assert.deepEqual((await forged(bob, input)).result, { status: "not_found" });
		assert.equal((await forged(app.browser(), input)).result.reason, "unauthenticated");
		assert.equal(
			(await forged(oscar, app.view("oscar", "globex"))).result.document.title,
			"Globex launch plan",
		);
		// Extra input keys change nothing either.
		const data = { ...input, tenantId: organizations.acme, actor: tenant.actor };
		assert.deepEqual((await bob.call("getDocument", { data })).result, { status: "not_found" });
	});

	it("rejects server-function requests from another site", async () => {
		for (const headers of [
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-site" },
			// From a browser that does not send it, Origin decides.
			{ "sec-fetch-site": undefined, origin: "https://evil.example" },
			{ "sec-fetch-site": undefined, origin: "null" },
		])
			for (const name of ["getDocument", "signOut"] as const) {
				const browser = alice.copy();
				const data = app.view("alice", "acme");
				await assert.rejects(browser.call(name, { data, headers }), /Forbidden/);
			}
		assert.equal((await alice.call("getViewer")).result.name, "Alice", "Alice is still signed in");
		// A GET has no Origin either. Then Referer decides, and a request without any is rejected.
		const viewer = (headers: Record<string, string>) =>
			alice.call("getViewer", { headers: { "sec-fetch-site": undefined, ...headers } });
		assert.equal((await viewer({ origin: app.origin })).result.name, "Alice");
		assert.equal((await viewer({ referer: `${app.origin}/login` })).result.name, "Alice");
		await assert.rejects(viewer({ referer: "https://evil.example/page" }), /Forbidden/);
		await assert.rejects(viewer({}), /Forbidden/);
	});

	it("refuses a read that expects another scope, or does not say which it expects", async () => {
		const stale = { status: "refused", reason: "stale_scope" };
		const { id, expected } = app.view("alice", "acme");
		const { people, organizations } = app.seeded;
		for (const name of ["getDocument", "getPeople"] as const) {
			for (const data of [
				undefined,
				null,
				{ id, expected: { ...expected, tenant: organizations.globex } },
				{ id, expected: { ...expected, actor: people.bob } },
				{ id, expected: { ...expected, tenant: [expected.tenant] } },
				{ id, expected: { actor: expected.actor } },
				{ id, expected: null },
				{ id },
			]) {
				const { result, response } = await alice.call(name, { data });
				assert.deepEqual(result, stale, JSON.stringify(data));
				assert.equal(response.headers.get("cache-control"), "no-store");
				assert.doesNotMatch(await response.text(), /Lisbon|solar kiln|Bob|Oscar/);
			}
			// Expecting Alice's scope makes nobody Alice.
			assert.deepEqual((await bob.call(name, { data: { id, expected } })).result, stale);
		}
		const headers = { "x-rolebook-tenant": organizations.globex };
		const { result } = await alice.call("getDocument", { data: { id, expected }, headers });
		assert.deepEqual(result, stale, "a header can still refuse as well");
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
		const title = async (organization: "acme" | "globex") =>
			(await browser.call("getDocument", { data: app.view("alice", organization) })).result.document
				?.title;

		assert.equal(
			(await select(organizations.globex, { "x-rolebook-actor": people.bob })).result,
			false,
		);
		assert.equal(await title("acme"), "Acme launch plan");
		assert.equal((await select(organizations.globex)).result, true);
		assert.equal(await title("globex"), "Globex launch plan");
		assert.equal(await title("acme"), undefined, "the page from before the switch is refused");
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
