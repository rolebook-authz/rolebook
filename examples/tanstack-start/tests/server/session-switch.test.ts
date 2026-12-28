/**
 * One session that changes organization while its page is rendering. The built server runs inside
 * this test, so that the switch can happen at one exact point: right after `beforeLoad` has read the
 * scope, and before the loader reads the document. The build itself has no hook for this.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { EXAMPLE_ROOT } from "../../scripts/example-root.ts";
import { ORIGIN_ENV, ROOT_ENV } from "../../src/server/config.server.ts";
import { SEEDED_DOCUMENT_ID } from "../../src/shared/document.ts";
import { type Browser, startApp, type TestApp } from "./harness.ts";

const page = `/documents/${SEEDED_DOCUMENT_ID}`;
const ACME = /Acme launch plan|Lisbon/;
const GLOBEX = /Globex launch plan|solar kiln/;
/** The admission's last read. The first one on a page belongs to `beforeLoad`. */
const MEMBERSHIP = 'FROM "member" WHERE "organizationId" = ? AND "userId" = ?';

type StartServer = { fetch(request: Request): Promise<Response>; close(): Promise<void> };

describe("a session that switches while its page renders", () => {
	let app: TestApp;
	let server: StartServer;
	let alice: Browser;
	before(async () => {
		app = await startApp();
		Object.assign(process.env, app.env, {
			[ORIGIN_ENV]: app.origin,
			[ROOT_ENV]: EXAMPLE_ROOT,
		});
		const built = new URL("../../dist/server/server.js", import.meta.url).href;
		server = (await import(built)).default;
		alice = (await app.signIn("alice")).copy((url, init) => server.fetch(new Request(url, init)));
	});
	after(async () => {
		await server?.close();
		await app?.stop();
	});

	it("stores and renders neither organization's document, then starts over", async (t) => {
		const { people, organizations } = app.seeded;
		const before = await (await alice.fetch(page)).text();
		assert.match(before, ACME);
		assert.match(before, new RegExp(organizations.acme));

		const { prepare } = DatabaseSync.prototype;
		let switches = 0;
		t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
			const statement = prepare.call(this, sql);
			if (switches > 0 || !sql.includes(MEMBERSHIP)) return statement;
			switches += 1;
			return {
				all(...values: string[]) {
					const rows = statement.all(...values);
					app.database
						.prepare('UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?')
						.run(organizations.globex, people.alice);
					return rows;
				},
			};
		});

		const during = await alice.fetch(page);
		const html = await during.text();
		assert.equal(switches, 1);
		// Globex's document under Acme's key, or on a page that says Acme, would be a leak.
		assert.doesNotMatch(html, GLOBEX);
		assert.doesNotMatch(html, ACME);
		assert.equal(during.status, 307);
		assert.equal(during.headers.get("location"), page);

		const next = await alice.fetch(page);
		assert.equal(next.status, 200);
		const settled = await next.text();
		assert.match(settled, GLOBEX);
		assert.doesNotMatch(settled, ACME);
		assert.equal(app.stderr(), "");
	});
});
