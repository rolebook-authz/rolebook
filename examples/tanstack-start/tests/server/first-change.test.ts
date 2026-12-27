/**
 * "Make your first change" in the README: Acme gets a second document. It starts private to its owner,
 * and a role on the first document says nothing about it.
 */
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { EXAMPLE_ROOT } from "../../scripts/example-root.ts";
import { openExecutor } from "../../src/server/database.server.ts";
import { createDocument } from "../../src/server/documents.server.ts";
import { resolveDatabaseFile } from "../../src/server/paths.server.ts";
import { createDocumentAdapter } from "../../src/server/sharing.server.ts";
import { SEEDED_DOCUMENT_ID } from "../../src/shared/document.ts";
import type { Person } from "../../src/shared/people.ts";
import { type Browser, startApp, type TestApp } from "./harness.ts";

let app: TestApp;
let people: Record<Person, Browser>;

before(async () => {
	app = await startApp();
	const executor = openExecutor(resolveDatabaseFile(app.env, EXAMPLE_ROOT));
	try {
		await createDocument(createDocumentAdapter(executor), {
			organizationId: app.seeded.organizations.acme,
			ownerId: app.seeded.people.alice,
			id: "budget",
			title: "Acme budget",
			body: "Hold ten percent in reserve.",
		});
	} finally {
		await executor.close();
	}
	const [alice, bob, oscar] = await Promise.all([
		app.signIn("alice"),
		app.signIn("bob"),
		app.signIn("oscar"),
	]);
	people = { alice, bob, oscar };
});
after(() => app.stop());

const status = async (person: Person, id: string) =>
	(await people[person].fetch(`/api/documents/${id}`)).status;

const change = async (kind: "grantRole" | "revokeMember", id: string) => {
	const response = await people.alice.execute({
		kind,
		resource: { type: "document", id },
		subject: { type: "user", id: app.seeded.people.bob },
		...(kind === "grantRole" ? { role: "viewer" } : {}),
		idempotencyKey: `first-change-${kind}-${id}`,
	});
	assert.equal((await response.json()).ok, true);
};

it("lets its owner in, and nobody else", async () => {
	const response = await people.alice.fetch("/api/documents/budget");
	assert.equal(response.status, 200);
	assert.equal((await response.json()).document.title, "Acme budget");
	assert.equal(await status("bob", "budget"), 404);
	assert.equal(await status("oscar", "budget"), 404);
	assert.equal((await app.browser().fetch("/api/documents/budget")).status, 401);
});

it("is shared and unshared on its own", async () => {
	await change("grantRole", SEEDED_DOCUMENT_ID);
	assert.equal(await status("bob", SEEDED_DOCUMENT_ID), 200);
	assert.equal(await status("bob", "budget"), 404, "a role on the plan does not open the budget");

	await change("grantRole", "budget");
	assert.equal(await status("bob", "budget"), 200);
	assert.equal(await status("oscar", "budget"), 404, "Globex has no such document");

	await change("revokeMember", "budget");
	assert.equal(await status("bob", "budget"), 404);
	assert.equal(await status("bob", SEEDED_DOCUMENT_ID), 200, "the plan is still shared");
});
