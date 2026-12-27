/** Pages rendered on the server: the status of a refusal, and one viewer's data never in another's. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { SEEDED_DOCUMENT_ID } from "../../src/shared/document.ts";
import { type Browser, startApp, type TestApp } from "./harness.ts";

const page = `/documents/${SEEDED_DOCUMENT_ID}`;

describe("server rendering", () => {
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

	it("renders the document into the HTML and keeps the page out of caches", async () => {
		const response = await alice.fetch(page);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("cache-control"), "no-store");
		const html = await response.text();
		assert.match(html, /<h1[^>]*>Acme launch plan<\/h1>/);
		// The router keeps a page's title and loader data after access ends, so neither names it.
		assert.match(html, /<title>Document · Shared documents<\/title>/);
	});

	it("redirects instead of failing when nobody is signed in", async () => {
		const response = await app.browser().fetch(page);
		assert.equal(response.status, 307);
		assert.equal(response.headers.get("location"), "/login");
		assert.doesNotMatch(await response.text(), /Acme|Globex/);
		const login = await app.browser().fetch("/login");
		assert.equal(login.status, 200);
		assert.match(await login.text(), /Sign in as/);
		assert.equal((await alice.fetch("/login")).headers.get("location"), "/");
	});

	it("answers 404 for a missing document and for a forbidden one, with the same page", async () => {
		const read = async (path: string) => {
			const response = await bob.fetch(path);
			assert.equal(response.status, 404);
			assert.equal(response.headers.get("cache-control"), "no-store");
			const html = await response.text();
			assert.doesNotMatch(html, /Acme launch plan|Lisbon/);
			return /<main[\s\S]*<\/main>/.exec(html)?.[0];
		};
		const forbidden = await read(page);
		assert.match(forbidden ?? "", /isn’t available to you/);
		for (const id of ["no-such-plan", "Launch_Plan", "a".repeat(65), "a".repeat(129)])
			assert.equal(await read(`/documents/${id}`), forbidden, id);
	});

	it("keeps concurrent renders of two organizations apart", async () => {
		const acme = { yes: /Acme launch plan/, no: /Globex launch plan|solar kiln/ };
		const globex = { yes: /Globex launch plan/, no: /Acme launch plan|Lisbon/ };
		const { people, organizations } = app.seeded;
		const renders = Array.from({ length: 40 }, async (_, index) => {
			const mine = index % 2 === 0;
			const response = await (mine ? alice : oscar).fetch(page);
			// The whole response, so the dehydrated query cache at its end is checked as well.
			const html = await response.text();
			assert.equal(response.status, 200);
			assert.match(html, mine ? acme.yes : globex.yes);
			assert.doesNotMatch(html, mine ? acme.no : globex.no);
			// Query keys name the viewer. Another viewer's key would mean a shared cache.
			assert.match(html, new RegExp(mine ? people.alice : people.oscar));
			assert.doesNotMatch(html, new RegExp(mine ? people.oscar : people.alice));
			assert.match(html, new RegExp(mine ? organizations.acme : organizations.globex));
		});
		await Promise.all(renders);
	});

	it("reported no error for any of this", () => {
		assert.equal(app.stderr(), "");
	});
});
