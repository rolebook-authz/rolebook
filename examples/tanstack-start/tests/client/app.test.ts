/** One browser page of the built app, from sign-in to sign-out, against the real server. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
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
const shows = (title: string) => page.until(title, () => page.text().includes(title));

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
	expect(page.text()).not.toMatch(ACME);
	expect(page.cached()).toMatch(GLOBEX);
	expect(page.cached()).not.toMatch(ACME);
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
	expect(page.text()).not.toMatch(ACME);
	expect(page.cached()).not.toMatch(ACME);
});

test("Alice removes Bob, whose next read is refused", async () => {
	await page.click("Acme");
	await page.until("Bob in the list", () => page.text().includes("Remove Bob"));
	await page.click("Remove Bob");
	[...document.querySelectorAll<HTMLButtonElement>("dialog button")].at(-1)?.click();
	await page.until("Bob to be gone", () => page.text().includes("No members besides the owner"));
	const bob = await page.app.signIn("bob");
	const { result } = await bob.call("getDocument", { data: { id: "launch-plan" } });
	expect(result).toEqual({ status: "not_found" });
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
	expect(page.text()).not.toMatch(ACME);
});
