/** What happens to the next request after a role, a membership or a session goes away. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { SEEDED_DOCUMENT_ID } from "../../src/shared/document.ts";
import { type Browser, startApp, type TestApp } from "./harness.ts";

const resource = { type: "document", id: SEEDED_DOCUMENT_ID };
const page = `/documents/${SEEDED_DOCUMENT_ID}`;

describe("access that ends", () => {
	let app: TestApp;
	let alice: Browser;
	let bob: Browser;
	before(async () => {
		app = await startApp();
		[alice, bob] = await Promise.all([app.signIn("alice"), app.signIn("bob")]);
	});
	after(() => app.stop());

	const change = async (kind: "grantRole" | "revokeMember", idempotencyKey: string) => {
		const subject = { type: "user", id: app.seeded.people.bob };
		const role = kind === "grantRole" ? { role: "viewer" } : {};
		const command = { kind, resource, subject, ...role, idempotencyKey };
		const result = await (await alice.execute(command)).json();
		assert.equal(result.ok, true, JSON.stringify(result));
	};
	/** Every way to read the document. All must agree. */
	const canRead = async (person: "alice" | "bob"): Promise<boolean> => {
		const browser = person === "alice" ? alice : bob;
		const [direct, http, html, sharing] = await Promise.all([
			browser.call("getDocument", { data: app.view(person, "acme") }),
			browser.fetch(`/api/documents/${SEEDED_DOCUMENT_ID}`),
			browser.fetch(page).then((response) => response.text()),
			browser
				.sharing("authorize", { resource, action: "read" })
				.then(async (response) => (response.ok ? (await response.json()).allowed : false)),
		]);
		const answers = [direct.result.status === "ok", http.ok, html.includes("Lisbon"), sharing];
		assert.equal(new Set(answers).size, 1, JSON.stringify(answers));
		return http.ok;
	};

	it("follows a share and its removal", async () => {
		assert.equal(await canRead("bob"), false);
		await change("grantRole", "share-with-bob-1");
		assert.equal(await canRead("bob"), true);

		const { result } = await bob.call("getDocument", { data: app.view("bob", "acme") });
		assert.equal(result.document.canManage, false);
		const { alice: aliceId } = app.seeded.people;
		const command = { kind: "revokeMember", resource, subject: { type: "user", id: aliceId } };
		const attempt = await bob.execute({ ...command, idempotencyKey: "bob-tries-0001" });
		assert.equal((await attempt.json()).ok, false);

		await change("revokeMember", "unshare-with-bob");
		assert.equal(await canRead("bob"), false);
	});

	it("ends with organization membership, while the document role is still stored", async () => {
		await change("grantRole", "share-with-bob-2");
		assert.equal(await canRead("bob"), true);
		const roles = app.roles();
		app.database
			.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
			.run(app.seeded.people.bob, app.seeded.organizations.acme);
		assert.equal(await canRead("bob"), false);
		assert.deepEqual(app.roles(), roles, "only the membership was removed");
		// Bob is still signed in, with nowhere to go.
		const viewer = (await bob.call("getViewer")).result;
		assert.equal(viewer.name, "Bob");
		assert.equal(viewer.id, app.seeded.people.bob, "a page without a scope still knows its actor");
		assert.equal(viewer.scope, undefined);
		assert.deepEqual(viewer.organizations, []);
		assert.equal((await bob.fetch(page)).status, 404);
	});

	it("ends with the session, for the next read and the next write", async () => {
		const roles = app.roles();
		app.database.prepare('DELETE FROM "session" WHERE "userId" = ?').run(app.seeded.people.alice);
		assert.equal(await canRead("alice"), false);
		const command = { kind: "revokeMember", resource, idempotencyKey: "after-sign-out" };
		const subject = { type: "user", id: app.seeded.people.bob };
		assert.equal((await alice.execute({ ...command, subject })).status, 401);
		assert.deepEqual(app.roles(), roles);
	});
});
