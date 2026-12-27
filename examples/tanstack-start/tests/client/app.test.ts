/** One browser page of the built app, from sign-in to sign-out, against the real server. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { serverFunctionId } from "../server/harness.ts";
import { openPage } from "./page.ts";

// Generous, for a busy machine. Nothing here waits for a fixed time.
setDefaultTimeout(30_000);

let page: Awaited<ReturnType<typeof openPage>>;
beforeAll(async () => {
	page = await openPage("/login");
}, 60_000);
afterAll(() => page.close());

const ACME = /Acme launch plan|Lisbon/;
const GLOBEX = /Globex launch plan|solar kiln/;
const readsDocument = (url: URL) =>
	url.search.includes("launch-plan") && url.pathname.startsWith("/_serverFn/");
const executes = (url: URL) => url.pathname.endsWith("/sharing.execute");
const calls = (name: Parameters<typeof serverFunctionId>[0]) => (url: URL) =>
	url.pathname.endsWith(serverFunctionId(name));
const shows = (title: string) => page.until(title, () => page.text().includes(title));

/** Nothing of a document is left: on the page, in its title, in the Query cache or in the router. */
const forgets = (document: RegExp) => {
	expect(page.text()).not.toMatch(document);
	expect(page.title()).not.toMatch(document);
	expect(page.cached()).not.toMatch(document);
	expect(page.routed()).not.toMatch(document);
};
/** Changes someone's role from another browser, as the owner of that organization's document. */
const change = async (owner: "alice" | "oscar", person: "alice" | "bob", share: boolean) => {
	const browser = await page.app.signIn(owner);
	const response = await browser.execute({
		kind: share ? "grantRole" : "revokeMember",
		resource: { type: "document", id: "launch-plan" },
		subject: { type: "user", id: page.app.seeded.people[person] },
		...(share ? { role: "viewer" } : {}),
		idempotencyKey: crypto.randomUUID(),
	});
	expect(await response.json()).toMatchObject({ ok: true });
};

test("Bob cannot open the document at first", async () => {
	await page.signInAs("bob");
	await shows("isn’t available to you");
	expect(page.text()).not.toMatch(ACME);
	await page.click("Sign out");
});

test("Alice shares it with Bob", async () => {
	await page.signInAs("alice");
	await shows("Acme launch plan");
	expect(page.text()).toContain("You own this document");
	await page.click("Let them read it");
	await page.until("Bob in the list", () => page.text().includes("Remove Bob"));
	expect(page.app.roles()).toHaveLength(2);
	await page.click("Sign out");
});

test("Bob reads it and gets no sharing controls", async () => {
	await page.signInAs("bob");
	await shows("Acme launch plan");
	expect(page.text()).toContain("Shared with you to read");
	expect(page.text()).not.toMatch(/Let them read it|People with access/);
	expect(page.title()).toBe("Document · Shared documents");
	expect(page.cached()).toMatch(ACME);
	expect(page.routed()).not.toMatch(ACME);
});

test("a revoked document leaves Bob's open page with the next read", async () => {
	await change("alice", "bob", false);
	const read = page.hold("response", readsDocument);
	await page.returnToTab(read);
	read.release();
	await shows("isn’t available to you");
	forgets(ACME);
	await change("alice", "bob", true);
	await page.click("Sign out");
});

test("a switch clears one organization's data, even when an answer arrives late", async () => {
	await page.signInAs("alice");
	await shows("People with access");
	expect(page.cached()).toMatch(ACME);

	const late = page.hold("response", readsDocument);
	await page.returnToTab(late);
	await page.click("Globex");
	await shows("Globex launch plan");
	late.release();
	await late.answered;
	await Bun.sleep(20);

	expect(page.text()).toMatch(GLOBEX);
	expect(page.cached()).toMatch(GLOBEX);
	forgets(ACME);
	expect(page.text()).not.toContain("People with access");
});

test("a change that leaves after the switch is refused, and shows nothing", async () => {
	await page.click("Acme");
	await page.until("Bob in the list", () => page.text().includes("Remove Bob"));
	const roles = page.app.roles();
	const stale = page.hold("request", executes);
	await page.click("Remove Bob");
	// The confirmation's own button has the same name and comes last.
	[...document.querySelectorAll<HTMLButtonElement>("dialog button")].at(-1)?.click();
	await stale.stopped;
	await page.click("Globex");
	await shows("Globex launch plan");
	stale.release();
	// Refused for its scope, whatever Alice may do in Globex.
	expect(await stale.answered).toBe(401);
	await shows("Globex launch plan");

	expect(page.app.roles()).toEqual(roles);
	forgets(ACME);
});

test("a change that leaves after the sign-out is refused, and shows nothing", async () => {
	await page.click("Acme");
	await page.until("Bob in the list", () => page.text().includes("Remove Bob"));
	const roles = page.app.roles();
	const stale = page.hold("request", executes);
	await page.click("Remove Bob");
	[...document.querySelectorAll<HTMLButtonElement>("dialog button")].at(-1)?.click();
	await stale.stopped;
	await page.click("Sign out");
	await shows("Sign in as");
	stale.release();
	expect(await stale.answered).toBe(401);
	await Bun.sleep(20);

	await shows("Sign in as");
	expect(page.app.roles()).toEqual(roles);
	expect(page.cached()).toBe("[]");
	expect(page.title()).toBe("Sign in · Shared documents");
	forgets(ACME);
	await page.signInAs("alice");
	await shows("Acme launch plan");
});

test("a switch to an organization that shares nothing keeps nothing of the last one", async () => {
	await shows("Acme launch plan");
	await change("oscar", "alice", false);
	await page.click("Globex");
	await shows("isn’t available to you");
	// The load of the same route failed, and a failed load keeps the loader data of the last one.
	expect(page.routed()).toContain('"status":"notFound"');
	forgets(ACME);
	forgets(GLOBEX);
	expect(page.routed()).not.toContain(`"tenant":"${page.app.seeded.organizations.acme}"`);
	await change("oscar", "alice", true);
});

test("Alice removes Bob, whose next read is refused", async () => {
	await page.click("Acme");
	await page.until("Bob in the list", () => page.text().includes("Remove Bob"));
	await page.click("Remove Bob");
	[...document.querySelectorAll<HTMLButtonElement>("dialog button")].at(-1)?.click();
	await page.until("Bob to be gone", () => page.text().includes("No members besides the owner"));
	const bob = await page.app.signIn("bob");
	const { result } = await bob.call("getDocument", { data: page.app.view("bob", "acme") });
	expect(result).toEqual({ status: "not_found" });
});

test("a refused switch says so, and reads again who is signed in", async () => {
	const { people, organizations } = page.app.seeded;
	page.app.database
		.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
		.run(people.alice, organizations.globex);
	await page.click("Globex");
	await page.until("the message", () => page.alert().includes("Couldn’t switch to Globex"));
	await shows("Acme launch plan");
	forgets(GLOBEX);
	expect(page.routed()).not.toContain("Globex");
});

test("a sign-out that never reaches the server says so, and does not look signed out", async () => {
	page.lose(calls("signOut"));
	await page.click("Sign out");
	await page.until("the message", () => page.alert().includes("Couldn’t sign you out"));
	await shows("Acme launch plan");
});

test("sign-out clears everything, even when an answer arrives late", async () => {
	const late = page.hold("response", readsDocument);
	await page.returnToTab(late);
	await page.click("Sign out");
	await shows("Sign in as");
	late.release();
	await late.answered;
	await Bun.sleep(20);
	expect(page.cached()).toBe("[]");
	forgets(ACME);
	expect(page.title()).toBe("Sign in · Shared documents");
	// Not who was signed in, nor where, and no match of a page that only they could open.
	const { people, organizations } = page.app.seeded;
	for (const text of [people.alice, organizations.acme, "Alice", "Acme", "launch-plan"])
		expect(page.routed()).not.toContain(text);
});

test("a sign-out during an outage still takes the document away", async () => {
	await page.signInAs("alice");
	await shows("Acme launch plan");
	page.lose(calls("signOut"), calls("getViewer"));
	await page.click("Sign out");
	await page.until("the error", () => page.routed().includes('"status":"error"'));
	expect(document.body.textContent).not.toMatch(ACME);
	forgets(ACME);
	expect(page.cached()).toBe("[]");
	expect(page.routed()).not.toContain(page.app.seeded.people.alice);
});
