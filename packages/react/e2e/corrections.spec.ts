import { type BrowserContext, expect, type Locator, type Page, test } from "@playwright/test";

test.beforeEach(async ({ request }) => {
	await request.post("/demo/reset");
});

async function actAs(page: Page, name: string): Promise<void> {
	await page.getByLabel("Acting as").selectOption({ label: name });
	await expect(page.locator("output[data-demo-session]")).toContainText(`Now acting as ${name}`);
}

function members(page: Page): Locator {
	return page.locator("section[data-rolebook-members]");
}

function hint(page: Page, name: string): Locator {
	return page.locator(`[data-demo-hints] dd[data-hint="${name}"]`);
}

function status(section: Locator): Locator {
	return section.locator("output[data-rolebook-status]").first();
}

function alertOf(section: Locator): Locator {
	return section.locator("[role=alert][data-rolebook-alert]").first();
}

async function stats(page: Page): Promise<{ executes: number; refusedAssertions: number }> {
	return (await (await page.request.get("/demo/stats")).json()) as {
		executes: number;
		refusedAssertions: number;
	};
}

async function executes(page: Page): Promise<number> {
	return (await stats(page)).executes;
}

async function twoPages(context: BrowserContext): Promise<[Page, Page]> {
	const a = await context.newPage();
	const b = await context.newPage();
	await a.goto("/");
	await actAs(a, "Olivia Owner");
	await b.goto("/");
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.olivia");
	await expect(hint(b, "ownership")).toHaveText("allowed");
	return [a, b];
}

test("B1: a saved row keeps keyboard focus, and stays mounted but disabled while re-read", async ({
	page,
}) => {
	await page.goto("/");
	await actAs(page, "Olivia Owner");
	const list = members(page);
	await list.getByLabel("Role for Vik Viewer").selectOption("editor");
	const save = list.getByRole("button", { name: "Save changes for Vik Viewer" });
	await save.focus();
	// Hold the re-read that follows the save, so the description stays stale. The client
	// prefers `sharing.describeAccessDetails`, so that is the read to hold.
	let release: () => void = () => undefined;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/v1/sharing.describeAccessDetails", async (route) => {
		await held;
		await route.continue().catch(() => undefined);
	});
	await page.keyboard.press("Enter");
	await expect(status(list)).toHaveText("Done.");
	await expect(list).toContainText("Showing the last known access");
	await expect(save).toBeFocused();
	await expect(save).toHaveAttribute("aria-disabled", "true");
	// The refusal is visible, not only announced: the demo styles [aria-disabled="true"].
	expect(await save.evaluate((node) => getComputedStyle(node).opacity)).toBe("0.5");
	await expect(list.getByRole("button", { name: "Remove Eden Editor" })).toHaveAttribute(
		"aria-disabled",
		"true",
	);
	// A draft typed during the re-read survives it.
	await list.getByLabel("Role for Eden Editor").selectOption("viewer");
	release();
	await expect(list).not.toContainText("Showing the last known access");
	await expect(list.getByLabel("Role for Vik Viewer")).toHaveValue("editor");
	await expect(list.getByLabel("Role for Eden Editor")).toHaveValue("viewer");
	await expect(save).toBeFocused();
	expect(await executes(page)).toBe(1);
});

test("B5: an identity switch in one page reaches the other through the cross-tab signal", async ({
	context,
}) => {
	const [a, b] = await twoPages(context);
	await actAs(a, "Mateo Manager");
	// Page B was not touched: the BroadcastChannel signal alone makes it re-read its session.
	await expect(b.locator("output[data-demo-session]")).toHaveText(
		"Session changed in another tab. Now acting as Mateo Manager in Acme.",
	);
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.mateo");
	await expect(hint(b, "ownership")).toHaveText("not_allowed");
	await expect(b.locator("section[data-rolebook-transfer]")).toHaveCount(0);
});

test("B5: without the signal, a stale page refuses to send, then resyncs on focus", async ({
	context,
}) => {
	const a = await context.newPage();
	const b = await context.newPage();
	// Page B gets no cross-tab signal, so only its own checks can catch the change.
	await b.addInitScript(() => {
		Object.defineProperty(window, "BroadcastChannel", { configurable: true, value: undefined });
	});
	await a.goto("/");
	await actAs(a, "Olivia Owner");
	await b.goto("/");
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.olivia");
	await expect(hint(b, "members")).toHaveText("allowed");

	await actAs(a, "Mateo Manager");
	// B still shows Olivia. Its request asserts Olivia while the cookie now says Mateo: the server
	// refuses it before running anything.
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.olivia");
	const list = members(b);
	await list.getByLabel("Role for Vik Viewer").selectOption("manager");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(b.locator("output[data-demo-session]")).toHaveText(
		"Your session changed in another tab, so the server refused this page's request before running it. Now acting as Mateo Manager in Acme.",
	);
	expect(await stats(b)).toMatchObject({ executes: 0 });
	expect((await stats(b)).refusedAssertions).toBeGreaterThan(0);
	// The refusal resynchronized B to the session the server actually holds.
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.mateo");
	await expect(hint(b, "ownership")).toHaveText("not_allowed");

	// Focus alone also resynchronizes.
	await actAs(a, "Eden Editor");
	await b.bringToFront();
	await b.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect(b.locator("output[data-demo-session]")).toHaveText(
		"Session changed in another tab. Now acting as Eden Editor in Acme.",
	);
	await expect(hint(b, "status")).toHaveText("denied");
});

test("B5: after a resync, an unknown change is recorded under the refreshed actor", async ({
	context,
}) => {
	const [a, b] = await twoPages(context);
	await actAs(a, "Mateo Manager");
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.mateo");
	await b.getByRole("button", { name: "Lose the response to the next change" }).click();
	const list = members(b);
	await list.getByLabel("Role for Vik Viewer").selectOption("manager");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(alertOf(list)).toContainText("could not confirm");
	const intents = list.locator("[data-rolebook-intents]");
	await expect(intents).toContainText("Change role — outcome unknown");
	// Olivia's view in page A never shows Mateo's unresolved change...
	await actAs(a, "Olivia Owner");
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.olivia");
	await expect(members(a).locator("[data-rolebook-intents]")).toHaveCount(0);
	await expect(intents).toHaveCount(0);
	// ...and it is back, still blocking, for Mateo.
	await actAs(b, "Mateo Manager");
	await expect(members(b).locator("[data-rolebook-intents]")).toContainText(
		"Change role — outcome unknown",
	);
});

test("B2: a scope switch drops the previous actor's one-time invitation link", async ({
	context,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const page = await context.newPage();
	await page.goto("/");
	await actAs(page, "Olivia Owner");
	const invite = page.locator("section[data-rolebook-invite]");
	await invite.getByLabel("Email address").fill("nia@acme.test");
	await invite.getByRole("button", { name: "Send invitation" }).click();
	await expect(status(invite)).toHaveText("Invitation created.");
	await expect(invite.getByRole("button", { name: "Copy invitation link" })).toBeVisible();
	await actAs(page, "Mateo Manager");
	await expect(page.locator("section[data-rolebook-invite]")).not.toContainText(
		"Invitation created.",
	);
	await expect(page.getByRole("button", { name: "Copy invitation link" })).toHaveCount(0);
});

test("the confirmation dialog is modal: the page behind it cannot be clicked", async ({ page }) => {
	await page.goto("/");
	await actAs(page, "Olivia Owner");
	await members(page).getByRole("button", { name: "Remove Vik Viewer" }).click();
	const dialog = page.getByRole("dialog", { name: "Remove Vik Viewer?" });
	await expect(dialog).toBeVisible();
	expect(await dialog.evaluate((node) => (node as HTMLDialogElement).matches(":modal"))).toBe(true);
	// The background is inert: clicking behind the dialog does nothing.
	await page
		.getByRole("button", { name: "Lose the response to the next change" })
		.click({ timeout: 1_000, trial: true })
		.then(
			() => {
				throw new Error("the page behind a modal dialog was clickable");
			},
			() => undefined,
		);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	expect(await executes(page)).toBe(0);
});

/**
 * G3: the race the old separate pre-check left open. A request is built while the page shows
 * Olivia; before it reaches the server another tab switches the shared cookie to Mateo. The held
 * request is released carrying the new cookie (as the browser would have sent it a moment later).
 */
async function stalePageWithoutSignal(context: BrowserContext): Promise<[Page, Page]> {
	const a = await context.newPage();
	const b = await context.newPage();
	await b.addInitScript(() => {
		Object.defineProperty(window, "BroadcastChannel", { configurable: true, value: undefined });
	});
	await a.goto("/");
	await actAs(a, "Olivia Owner");
	await b.goto("/");
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.olivia");
	await expect(hint(b, "ownership")).toHaveText("allowed");
	return [a, b];
}

const MATEO_COOKIE = "rolebook_demo_session=acme.mateo";

test("G3: an execute built for Olivia and sent with Mateo's cookie is refused before it runs", async ({
	context,
}) => {
	const [a, b] = await stalePageWithoutSignal(context);
	let holdRoute: (route: import("@playwright/test").Route) => void = () => undefined;
	const held = new Promise<import("@playwright/test").Route>((resolve) => {
		holdRoute = resolve;
	});
	await b.route("**/v1/sharing.execute", (route) => holdRoute(route));
	const list = members(b);
	await list.getByLabel("Role for Vik Viewer").selectOption("manager");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	const route = await held;
	expect(route.request().headers()["x-rolebook-demo-expected-session"]).toBe("acme.olivia");
	await actAs(a, "Mateo Manager");
	await route.continue({ headers: { ...route.request().headers(), cookie: MATEO_COOKIE } });
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.mateo");
	expect(await stats(b)).toMatchObject({ executes: 0 });
	expect((await stats(b)).refusedAssertions).toBeGreaterThan(0);
	// Nothing changed on the server: Vik is still a viewer.
	await expect(members(a).getByLabel("Role for Vik Viewer")).toHaveValue("viewer");
	// The refusal settled the intent as not applied: nothing is left waiting.
	await expect(members(b).locator("[data-rolebook-intents]")).toHaveCount(0);
});

test("G3: a delayed read cannot show Mateo's answer under Olivia's label", async ({ context }) => {
	const [a, b] = await stalePageWithoutSignal(context);
	// Record every (label, ownership hint) pair page B ever displays.
	await b.evaluate(() => {
		const seen: string[] = [];
		(window as unknown as { seen: string[] }).seen = seen;
		const record = () => {
			const label = (document.querySelector("select") as HTMLSelectElement | null)?.value ?? "";
			const ownership = document.querySelector('[data-hint="ownership"]')?.textContent ?? "";
			seen.push(`${label}|${ownership}`);
		};
		new MutationObserver(record).observe(document.body, {
			subtree: true,
			childList: true,
			characterData: true,
			attributes: true,
		});
	});
	let holdRoute: (route: import("@playwright/test").Route) => void = () => undefined;
	const held = new Promise<import("@playwright/test").Route>((resolve) => {
		holdRoute = resolve;
	});
	// Olivia saves a change; the first re-read that follows is held, later reads pass.
	// The client prefers `sharing.describeAccessDetails`, so that is the read to hold.
	let holding = true;
	await b.route("**/v1/sharing.describeAccessDetails", (route) => {
		if (!holding) return route.continue();
		holding = false;
		holdRoute(route);
		return undefined;
	});
	const list = members(b);
	await list.getByLabel("Role for Vik Viewer").selectOption("editor");
	await list.getByRole("button", { name: "Save changes for Vik Viewer" }).click();
	await expect(status(list)).toHaveText("Done.");
	const route = await held;
	await actAs(a, "Mateo Manager");
	await route.continue({ headers: { ...route.request().headers(), cookie: MATEO_COOKIE } });
	await expect(b.getByLabel("Acting as")).toHaveValue("acme.mateo");
	await expect(hint(b, "ownership")).toHaveText("not_allowed");
	const seen = await b.evaluate(() => (window as unknown as { seen: string[] }).seen);
	expect(seen.length).toBeGreaterThan(0);
	expect(seen).not.toContain("acme.olivia|not_allowed");
	expect((await stats(b)).refusedAssertions).toBeGreaterThan(0);
});

test("demo directory: a search held across a tenant switch renders no other tenant's people", async ({
	context,
}) => {
	const [a, b] = await stalePageWithoutSignal(context);
	// Record every (label, directory rows) pair page B ever displays.
	await b.evaluate(() => {
		const seen: string[] = [];
		(window as unknown as { seen: string[] }).seen = seen;
		new MutationObserver(() => {
			const label = (document.querySelector("select") as HTMLSelectElement | null)?.value ?? "";
			const rows = [...document.querySelectorAll("[data-rolebook-directory] label")]
				.map((node) => node.textContent ?? "")
				.join(";");
			seen.push(`${label}|${rows}`);
		}).observe(document.body, {
			subtree: true,
			childList: true,
			characterData: true,
			attributes: true,
		});
	});
	let holdRoute: (route: import("@playwright/test").Route) => void = () => undefined;
	const held = new Promise<import("@playwright/test").Route>((resolve) => {
		holdRoute = resolve;
	});
	let holding = true;
	await b.route("**/demo/directory*", (route) => {
		if (!holding) return route.continue();
		holding = false;
		holdRoute(route);
		return undefined;
	});
	const invite = b.locator("section[data-rolebook-invite]");
	await invite.getByLabel("Search people").fill("");
	await invite.getByRole("button", { name: "Search" }).click();
	const route = await held;
	expect(route.request().headers()["x-rolebook-demo-expected-session"]).toBe("acme.olivia");
	// Another tab switches the shared cookie to Globex; the held search arrives with it.
	await actAs(a, "Gina Globex");
	await route.continue({
		headers: { ...route.request().headers(), cookie: "rolebook_demo_session=globex.gina" },
	});
	await expect(b.getByLabel("Acting as")).toHaveValue("globex.gina");
	const seen = await b.evaluate(() => (window as unknown as { seen: string[] }).seen);
	expect(seen.length).toBeGreaterThan(0);
	for (const entry of seen) {
		if (entry.startsWith("acme.")) expect(entry).not.toMatch(/Globex|globex\.test/);
	}
	expect((await stats(b)).refusedAssertions).toBeGreaterThan(0);
});
